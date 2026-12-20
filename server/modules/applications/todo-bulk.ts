// To do in bulk: approve or skip many applications at once, skip the ones whose posting is old (with Undo),
// and answer a question several waiting applications ask with one answer ("Answer once").
import { z } from "zod";
import type { Db } from "@/server/db/types";
import { ValidationError } from "@/server/core/errors";
import { normalize } from "@/shared/text";
import { getApplication, IllegalTransitionError, listApplications, listOpenQuestions, transition, type ApplicationListItem } from "./applications.repository";
import { answerQuestion, approveApplication, blockingQuestions, skipApplication, type QuestionOption } from "./applications.service";

/** A posting older than this many days is "old": most replies come in the first few days. */
export const OLD_POSTING_DAYS = 10;

/** At most this many applications in one bulk decision. */
const MAX_AT_ONCE = 300;

/** When a job was posted, as best known: the board's date, else when Jobrx first saw it, else when it was prepared. */
export function postedAt(app: Pick<ApplicationListItem, "created_at"> & { job: { posted_at: string | null; first_seen_at?: string | null } }): string {
  return app.job.posted_at ?? app.job.first_seen_at ?? app.created_at;
}

/** Whether an application in Ready to approve can be approved from there (a manual one the runner wrote a note on is yours to apply). */
export const canApprove = (app: { status: string; apply_note: string | null }) => app.status === "queued" || (app.status === "manual" && app.apply_note == null);

const ids = z.array(z.string().uuid()).min(1, "Pick at least one.").max(MAX_AT_ONCE);

/** What a bulk decision did. */
export type BulkResult = { done: number; failed: number };

/**
 * Approves or skips several applications. Ones that can't move that way (already decided elsewhere) are
 * counted as failed, and the rest still go ahead.
 *
 * @param catalog - The service-role client approving confirms question wordings with.
 */
export async function decideMany(db: Db, catalog: Db, userId: string, applicationIds: string[], decision: "approve" | "skip"): Promise<BulkResult> {
  const result: BulkResult = { done: 0, failed: 0 };
  for (const id of ids.parse(applicationIds)) {
    try {
      if (decision === "approve") await approveApplication(db, catalog, userId, id);
      else await skipApplication(db, userId, id, {});
      result.done++;
    } catch (err) {
      if (!(err instanceof ValidationError || err instanceof IllegalTransitionError)) throw err;
      result.failed++;
    }
  }
  return result;
}

/** Ready to approve's statuses. */
const READY = ["queued", "manual"] as const;

/** The applications in Ready to approve whose posting is older than {@link OLD_POSTING_DAYS}. */
export async function listOldReady(db: Db, userId: string, now: Date): Promise<ApplicationListItem[]> {
  const cutoff = now.getTime() - OLD_POSTING_DAYS * 86_400_000;
  // Ones the runner handed back (a note on a manual one) are on the board, not in Ready to approve.
  return (await listApplications(db, userId, READY)).filter((a) => a.apply_note == null && Date.parse(postedAt(a)) < cutoff);
}

/** One skipped application and where it was, so Undo can put it back. */
export type Skipped = { id: string; from: "queued" | "manual" };

/** Skips every application in Ready to approve whose posting is old; returns them for Undo. */
export async function skipOldReady(db: Db, userId: string, now: Date): Promise<Skipped[]> {
  const skipped: Skipped[] = [];
  for (const app of await listOldReady(db, userId, now)) {
    try {
      await transition(db, app.id, "skipped", "user:skip", { reason: `Posted over ${OLD_POSTING_DAYS} days ago` });
      skipped.push({ id: app.id, from: app.status === "manual" ? "manual" : "queued" });
    } catch (err) {
      if (!(err instanceof IllegalTransitionError)) throw err;
    }
  }
  return skipped;
}

const skippedInput = z.array(z.object({ id: z.string().uuid(), from: z.enum(["queued", "manual"]) })).max(MAX_AT_ONCE);

/** Puts skipped applications back where they were (Undo); returns how many came back. */
export async function undoSkips(db: Db, userId: string, items: Skipped[]): Promise<number> {
  let back = 0;
  for (const item of skippedInput.parse(items)) {
    const app = await getApplication(db, userId, item.id, { fresh: true });
    if (app?.status !== "skipped") continue;
    await transition(db, app.id, "queued", "user:undo_skip");
    if (item.from === "manual") await transition(db, app.id, "manual", "user:undo_skip");
    back++;
  }
  return back;
}

/** A question several applications in Missing answers wait on, asked the same way. */
export type RepeatQuestion = {
  /** Stable while the same questions wait: the wording, the kind of field and its options. */
  key: string;
  question: string;
  fieldType: string;
  /** A select's option labels; empty for text and yes/no. */
  options: string[];
  /** The questions, as application id and question id. */
  rows: { applicationId: string; questionId: string }[];
};

/** Answer once: the repeated questions, and per application the keys it waits on (null when one of its questions is asked only there). */
export type RepeatQuestions = { questions: RepeatQuestion[]; needs: Record<string, string[] | null> };

const optionLabels = (options: unknown) => ((options as QuestionOption[] | null) ?? []).map((o) => o.label);

/**
 * The required questions waiting on you that more than one application in Missing answers asks, the same
 * wording with the same kind of field and options, most applications first. File uploads are left out.
 */
export async function listRepeatQuestions(db: Db, userId: string): Promise<RepeatQuestions> {
  const open = (await listOpenQuestions(db, userId, ["needs_input"])).filter((q) => q.required && q.answer == null);
  const groups = new Map<string, RepeatQuestion>();
  const byApp = new Map<string, Set<string>>();
  for (const q of open) {
    const wording = normalize(q.question);
    const key = [wording, q.field_type ?? "text", optionLabels(q.options).map(normalize).sort().join("|")].join("::");
    (byApp.get(q.applications.id) ?? byApp.set(q.applications.id, new Set()).get(q.applications.id)!).add(key);
    if (!wording || q.field_type === "file") continue;
    const group = groups.get(key) ?? { key, question: q.question.trim(), fieldType: q.field_type ?? "text", options: optionLabels(q.options), rows: [] };
    group.rows.push({ applicationId: q.applications.id, questionId: q.id });
    groups.set(key, group);
  }
  const questions = [...groups.values()]
    .filter((g) => new Set(g.rows.map((r) => r.applicationId)).size > 1)
    .sort((a, b) => b.rows.length - a.rows.length || a.question.localeCompare(b.question));
  const repeated = new Set(questions.map((g) => g.key));
  const needs = Object.fromEntries([...byApp].map(([id, keys]) => [id, [...keys].every((k) => repeated.has(k)) ? [...keys] : null]));
  return { questions, needs };
}

/** What Answer once did. */
export type AnswerOnceResult = { answered: number; moved: number };

const answersInput = z.array(z.object({ key: z.string(), answer: z.string() }));

/**
 * Answers repeated questions: each answer goes on every application asking it (a select's answer is its
 * option label, a yes/no one "yes" or "no") and is remembered for later forms. Applications with nothing
 * left to answer move to Ready to approve. Blank answers are left as they were.
 */
export async function answerOnce(db: Db, catalog: Db, userId: string, input: { key: string; answer: string }[]): Promise<AnswerOnceResult> {
  const wanted = answersInput.parse(input).filter((a) => a.answer.trim());
  if (wanted.length === 0) throw new ValidationError("Enter at least one answer.");
  const { questions } = await listRepeatQuestions(db, userId);
  const touched = new Set<string>();
  let answered = 0;
  for (const { key, answer } of wanted) {
    const group = questions.find((g) => g.key === key);
    if (!group) continue; // answered meanwhile
    let saved = false;
    for (const row of group.rows) {
      const app = await getApplication(db, userId, row.applicationId, { fresh: true });
      const q = app?.questions.find((x) => x.id === row.questionId);
      if (!app || !q) continue;
      if (q.answer != null) {
        // Filled meanwhile by this answer being remembered: its application may have moved.
        touched.add(app.id);
        answered++;
        continue;
      }
      // A select is answered by its value, which differs from form to form: find this form's option by its label.
      const raw = q.field_type === "select" || q.field_type === "multiselect"
        ? ((q.options as QuestionOption[] | null) ?? []).find((o) => normalize(o.label) === normalize(answer))?.value
        : answer;
      if (raw == null) continue;
      // Remembered once (it then fills the same question elsewhere too); free text stays with each application.
      const save: boolean = !saved && q.field_type !== "textarea";
      await answerQuestion(db, catalog, userId, { applicationId: app.id, questionId: q.id, answer: raw, save });
      saved ||= save;
      touched.add(app.id);
      answered++;
    }
  }
  let moved = 0;
  for (const id of touched) {
    const app = await getApplication(db, userId, id, { fresh: true });
    if (!app) continue;
    if (app.status === "needs_input" && blockingQuestions(app).length === 0) await transition(db, id, "queued", "user:answer");
    if (app.status !== "needs_input" || blockingQuestions(app).length === 0) moved++;
  }
  return { answered, moved };
}
