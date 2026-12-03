// Public API of the applications module. Status only ever changes through
// transition(); the database enforces the allowed moves. Answering a Needs-you
// question can save the answer for reuse (to the profile or the question
// catalog) and moves the application to the review queue once nothing
// required is left (a saved answer also fills the same question on the user's
// other waiting applications); approving confirms the question mappings it used.
import { z } from "zod";
import type { Db, Json } from "@/server/db/types";
import { ValidationError } from "@/server/core/errors";
import { addLesson } from "@/server/modules/lessons/lessons.service";
import { saveProfileAnswer } from "@/server/modules/profile/profile.service";
import type { FormQuestion } from "@/server/integrations/ats/forms";
import { shapeAnswer, type AnswerValue } from "@/server/modules/prepare/answers";
import { confirmAlias, ensureQuestion, insertAlias, listAliases, listQuestions, saveAnswer, type Question } from "@/server/modules/questions/questions.service";
import { normalize } from "@/shared/text";
import {
  getApplication,
  listMatchedChecks,
  listOpenQuestions,
  listTransitions,
  markChecked,
  transition,
  updateQuestion,
  type ApplicationQuestion,
  type ApplicationListItem,
} from "./applications.repository";
import { USER_MOVE_TARGETS, type AppStatus } from "./application-status";

export {
  countByStatus,
  expireClosedApplications,
  markNoReply,
  getApplication,
  getSkipReason,
  IllegalTransitionError,
  listApplications,
  listTransitions,
  transition,
  type Application,
  type ApplicationJob,
  type ApplicationListItem,
  type BriefQuestion,
  type ApplicationQuestion,
  type ApplicationWithDetails,
} from "./applications.repository";
export * from "./application-status";

/**
 * Replaces one question's answer with a fresh AI draft, marked to check. Only
 * on applications still waiting (Needs you, Review, Apply yourself).
 *
 * @throws {@link ValidationError} when the application or question is gone or no longer editable.
 */
export async function setDraftedAnswer(db: Db, userId: string, applicationId: string, questionId: string, answer: string): Promise<void> {
  const app = await getApplication(db, userId, applicationId);
  const q = app?.questions.find((x) => x.id === questionId);
  if (!app || !q) throw new ValidationError("That question is gone; reload the page.");
  if (!["queued", "needs_input", "manual"].includes(app.status)) throw new ValidationError("This application can't be edited any more.");
  await updateQuestion(db, q.id, { answer, answer_value: answer, bucket: "drafted", answer_source: "drafted", user_approved: false, needs_check: true, reason: null });
}

/** Statuses on the Review page. */
export const REVIEW_STATUSES: readonly AppStatus[] = ["queued"];

/** An option of a select question, as stored on `application_questions.options`. */
export type QuestionOption = { label: string; value: string; decline?: boolean };

/** Required questions still waiting for your answer (Missing answers). */
export function blockingQuestions<Q extends Pick<ApplicationQuestion, "required" | "bucket">>(app: { questions: Q[] }): Q[] {
  return app.questions.filter((q) => q.required && q.bucket === "needs_user");
}

/** Required steps the runner leaves for you in the Chrome window (an assessment, a file to attach). */
export function yourSteps<Q extends Pick<ApplicationQuestion, "required" | "bucket">>(app: { questions: Q[] }): Q[] {
  return app.questions.filter((q) => q.required && q.bucket === "cannot_automate");
}

/** The answer a form takes, from what was typed or picked. */
function parseAnswer(q: ApplicationQuestion, raw: string): { answer: string; value: Json } {
  const text = raw.trim();
  if (!text) throw new ValidationError("Enter an answer.");
  const options = (q.options as QuestionOption[] | null) ?? [];
  if (q.field_type === "select" || q.field_type === "multiselect") {
    const option = options.find((o) => o.value === text);
    if (!option) throw new ValidationError("Pick one of the options.");
    return { answer: option.label, value: q.field_type === "multiselect" ? [option.value] : option.value };
  }
  if (q.field_type === "boolean") {
    if (text !== "yes" && text !== "no") throw new ValidationError("Pick yes or no.");
    return { answer: text === "yes" ? "Yes" : "No", value: text === "yes" };
  }
  return { answer: text, value: text };
}

/** A typed answer as a catalog question stores it (so the next form can fit it to its own options). */
export function storedValue(question: Pick<Question, "answer_type">, answer: string): NonNullable<Json> {
  switch (question.answer_type) {
    case "boolean":
      return /^(yes|true|y)\b/i.test(answer.trim());
    case "number": {
      const n = Number(answer.replace(/[^0-9.]/g, ""));
      if (!Number.isFinite(n)) throw new ValidationError("Enter a number to save it.");
      return n;
    }
    case "range": {
      const nums = [...answer.replace(/,/g, "").matchAll(/(\d+(?:\.\d+)?)\s*(k)?/gi)].map((m) => Number(m[1]) * (m[2] ? 1000 : 1));
      if (nums.length === 0) throw new ValidationError("Enter a number or range to save it.");
      return { min: nums[0], max: nums[1] ?? nums[0] };
    }
    default:
      return answer;
  }
}

const answerType = (fieldType: string | null) => (fieldType === "boolean" ? "boolean" : fieldType?.includes("select") ? "choice" : "text");
const questionKey = (label: string) => normalize(label).replace(/ /g, "_").slice(0, 60) || "question";

/**
 * Saves an answer for reuse: to the profile for contact questions, to the
 * question's stored answer, or (for a question the catalog doesn't know) as a
 * new catalog question with this wording as a confirmed alias.
 *
 * @returns Where it was saved, or a hint where to change it instead.
 */
async function saveForReuse(db: Db, catalog: Db, userId: string, q: ApplicationQuestion, answer: string): Promise<{ questionId: string | null; note: string }> {
  const known = q.question_id ? (await listQuestions(db)).find((c) => c.id === q.question_id) : undefined;
  // A pick from the form's own list ("United States") is this form's wording, not a profile value like "Atlanta, GA".
  if (known?.answer_source === "profile" && q.field_type !== "text" && q.field_type !== "textarea") {
    return { questionId: known.id, note: "Answered here; your profile is unchanged, since this was picked from the form's list." };
  }
  if (known?.answer_source === "profile") {
    return (await saveProfileAnswer(db, userId, known.key, answer))
      ? { questionId: known.id, note: "Saved to your profile." }
      : { questionId: known.id, note: "Answered here only; change it on your Profile page to reuse it." };
  }
  if (known?.answer_source === "criteria") return { questionId: known.id, note: "Answered here only; change it on the Search page to reuse it." };
  if (known?.answer_source === "skill_years") return { questionId: known.id, note: "Answered here only; set the years on your Profile page to reuse it." };
  if (known && known.answer_source !== "answer") return { questionId: known.id, note: "Answered here only." };
  const question = known ?? (await ensureQuestion(catalog, { key: questionKey(q.question), label: q.question, category: "other", answer_type: answerType(q.field_type) }));
  const value = storedValue(question, answer);
  await saveAnswer(db, userId, question.id, value);
  await insertAlias(catalog, { normalized_text: normalize(q.question), question_id: question.id, confirmed: true });
  const filled = await fillWaiting(db, userId, q, question.id, value);
  const elsewhere = filled > 0 ? ` Also filled on ${filled} other waiting application${filled === 1 ? "" : "s"}.` : "";
  return { questionId: question.id, note: `Saved; it fills in automatically on the next form that asks.${elsewhere}` };
}

/** Statuses whose unanswered questions a saved answer fills straight away. */
const WAITING: readonly AppStatus[] = ["needs_input", "queued", "manual"];

/**
 * Fills a just-saved answer into the same question on the user's other
 * waiting applications: the same wording, or a wording mapped to the same
 * catalog question (flipped when it asks the opposite). An application left
 * with no required blockers moves to review.
 *
 * @returns How many questions were filled.
 */
async function fillWaiting(db: Db, userId: string, source: ApplicationQuestion, questionId: string, value: NonNullable<Json>): Promise<number> {
  const open = (await listOpenQuestions(db, userId, WAITING)).filter((r) => r.id !== source.id);
  if (open.length === 0) return 0;
  const aliases = await listAliases(db);
  const wording = normalize(source.question);
  const touched = new Set<string>();
  let filled = 0;
  for (const row of open) {
    const text = normalize(row.question);
    const alias = aliases.get(text);
    if (text !== wording && alias?.question_id !== questionId) continue;
    const inverted = text !== wording && alias?.polarity === "inverted";
    const options = (row.options as QuestionOption[] | null) ?? [];
    const shaped = shapeAnswer({ fieldType: (row.field_type ?? "text") as FormQuestion["fieldType"], options }, value as AnswerValue, inverted);
    if (!shaped) continue;
    await updateQuestion(db, row.id, {
      answer: shaped.answer, answer_value: shaped.value as Json, bucket: "auto", answer_source: "answer", question_id: questionId,
      needs_check: text !== wording && !alias?.confirmed, reason: null,
    });
    touched.add(row.applications.id);
    filled++;
  }
  for (const id of touched) {
    const app = await getApplication(db, userId, id);
    if (app?.status === "needs_input" && blockingQuestions(app).length === 0) await transition(db, id, "queued", "user:answer");
  }
  return filled;
}

const answerInput = z.object({ applicationId: z.string().uuid(), questionId: z.string().uuid(), answer: z.string(), save: z.boolean() });

/**
 * Answers one question of an application (Needs you, or an edit on review).
 * With `save`, the answer is stored for reuse. When the last required blocker
 * of a Needs-you application is answered, it moves to the review queue.
 *
 * @returns A short note for the owner, and whether the application moved to review.
 * @throws {@link ValidationError} for an empty answer or an option that isn't offered.
 */
export async function answerQuestion(
  db: Db,
  catalog: Db,
  userId: string,
  input: { applicationId: string; questionId: string; answer: string; save: boolean; lesson?: string },
): Promise<{ note: string; movedToReview: boolean; reapproved: boolean }> {
  const { applicationId, questionId, answer: raw, save } = answerInput.parse(input);
  const app = await getApplication(db, userId, applicationId);
  const q = app?.questions.find((x) => x.id === questionId);
  if (!app || !q) throw new ValidationError("That question is gone; reload the page.");
  const { answer, value } = parseAnswer(q, raw);
  const reuse = save ? await saveForReuse(db, catalog, userId, q, answer) : { questionId: q.question_id, note: "Saved for this application." };
  await updateQuestion(db, q.id, {
    answer, answer_value: value, bucket: "auto", answer_source: "user", user_approved: true, needs_check: false, reason: null,
    question_id: reuse.questionId,
  });
  if (input.lesson?.trim()) {
    await addLesson(db, userId, { rule: input.lesson, scope: "answers", source: `Answering "${q.question}" for ${app.job.title} at ${app.job.company_name}` });
  }

  const stillBlocked = blockingQuestions({ questions: app.questions.filter((x) => x.id !== q.id) });
  const movedToReview = app.status === "needs_input" && stillBlocked.length === 0;
  if (movedToReview) await transition(db, app.id, "queued", "user:answer");
  const reapproved = movedToReview && (await sentHereByRunner(db, app.id)) && (await reapprove(db, catalog, userId, app.id));
  return { note: reuse.note, movedToReview, reapproved };
}

/** Free-text answers stay with their application; short ones are remembered for other forms. */
const isFreeText = (q: ApplicationQuestion) => q.field_type === "textarea" || q.answer_source === "drafted";

/**
 * Saves an application's answers as you change them (or a group at once). Only what changed is saved,
 * blank ones are left as they were, and short answers are remembered for other applications. With
 * `confirmUnchanged` ("Looks good" under Double-check these), answers marked to double-check that you
 * left as they were are marked checked too.
 *
 * @returns A short note, and whether the application moved to review.
 * @throws {@link ValidationError} for an option that isn't offered (nothing after it is saved).
 */
export async function answerQuestions(
  db: Db,
  catalog: Db,
  userId: string,
  input: { applicationId: string; answers: { questionId: string; answer: string }[]; confirmUnchanged?: boolean },
): Promise<{ note: string; movedToReview: boolean; reapproved: boolean }> {
  const app = await getApplication(db, userId, z.string().uuid().parse(input.applicationId));
  if (!app) throw new ValidationError("That application is gone; reload the page.");
  let saved = 0;
  let remembered = 0;
  let confirmed = 0;
  let cleared = 0;
  const confirmedWordings = new Map<string, string>();
  for (const { questionId, answer: raw } of input.answers) {
    const q = app.questions.find((x) => x.id === questionId);
    if (!q) continue;
    if (!raw.trim()) {
      // Blank: never answered (left as it is), or an answer you cleared (an optional one is sent empty).
      if (q.answer == null) continue;
      if (q.required) throw new ValidationError(`"${q.question.slice(0, 80)}" is required, so it can't be left empty.`);
      await updateQuestion(db, q.id, { answer: null, answer_value: null, bucket: "auto", answer_source: "user", user_approved: true, needs_check: false, reason: "left empty by you" });
      cleared++;
      continue;
    }
    const { answer, value } = parseAnswer(q, raw);
    const changed = answer !== q.answer;
    if (!changed && !(input.confirmUnchanged && q.needs_check) && q.bucket !== "needs_user") continue;
    if (!changed && q.answer != null) {
      if (!input.confirmUnchanged || !q.needs_check) continue;
      // The same answer, looked at: it's checked.
      await updateQuestion(db, q.id, { user_approved: true, needs_check: false });
      if (q.question_id && q.answer_source !== "drafted") confirmedWordings.set(normalize(q.question), q.question_id);
      confirmed++;
      continue;
    }
    const save = !isFreeText(q);
    const reuse = save ? await saveForReuse(db, catalog, userId, q, answer) : { questionId: q.question_id, note: "" };
    await updateQuestion(db, q.id, {
      answer, answer_value: value, bucket: "auto", answer_source: "user", user_approved: true, needs_check: false, reason: null,
      question_id: reuse.questionId,
    });
    saved++;
    if (reuse.note.startsWith("Saved")) remembered++;
  }
  const alsoCleared = await confirmWordings(db, catalog, userId, confirmedWordings, app.id);
  // Read again: a remembered answer can also have filled this application's other questions (and moved it).
  const fresh = saved > 0 ? await getApplication(db, userId, app.id) : null;
  const movedToReview = app.status === "needs_input" && !!fresh && (fresh.status === "queued" || blockingQuestions(fresh).length === 0);
  if (movedToReview && fresh?.status === "needs_input") await transition(db, app.id, "queued", "user:answer");
  // The runner sent it here from a form you'd approved: answered, it goes back to the runner, approved again,
  // unless answers drafted by AI there are still for you to check (then it waits in Ready to approve).
  const reapproved = movedToReview && (await sentHereByRunner(db, app.id)) && (await reapprove(db, catalog, userId, app.id));
  const parts = [
    saved ? `Saved ${saved} ${saved === 1 ? "answer" : "answers"}${remembered ? ` (${remembered} remembered for other applications)` : ""}.` : "",
    cleared ? `Cleared ${cleared} ${cleared === 1 ? "answer" : "answers"}; ${cleared === 1 ? "it's" : "they're"} sent empty.` : "",
    confirmed ? `Marked ${confirmed} as checked.` : "",
    alsoCleared ? `Also checked on ${alsoCleared} other ${alsoCleared === 1 ? "application" : "applications"}.` : "",
  ].filter(Boolean);
  return { note: parts.join(" ") || "Nothing changed.", movedToReview, reapproved };
}

/**
 * Moves on applications in Missing answers with nothing left to answer (their last answers were filled in another
 * way: a saved answer, your profile): to Ready to approve, or back to the runner, approved again, when it sent them
 * there and nothing on them is left to check (as answering does).
 *
 * @returns The ids it moved.
 */
export async function settleAnswered(db: Db, catalog: Db, userId: string, apps: ApplicationListItem[]): Promise<string[]> {
  const done = apps.filter((a) => a.status === "needs_input" && blockingQuestions(a).length === 0);
  for (const app of done) {
    await transition(db, app.id, "queued", "system:answered");
    if (await sentHereByRunner(db, app.id)) await reapprove(db, catalog, userId, app.id);
  }
  return done.map((a) => a.id);
}

/** Whether an application's questions came from the runner going through its form after you approved it. */
async function sentHereByRunner(db: Db, applicationId: string): Promise<boolean> {
  const { data } = await db
    .from("application_events")
    .select("cause")
    .eq("application_id", applicationId)
    .eq("to_status", "needs_input")
    .order("created_at", { ascending: false })
    .limit(1);
  return data?.[0]?.cause === "worker:form_questions";
}

/** Approves it again when nothing on it is left to check; whether it did. */
async function reapprove(db: Db, catalog: Db, userId: string, applicationId: string): Promise<boolean> {
  const app = await getApplication(db, userId, applicationId, { fresh: true });
  if (!app || app.status !== "queued" || app.questions.some((q) => q.bucket === "drafted" || q.needs_check)) return false;
  await approveApplication(db, catalog, userId, applicationId);
  return true;
}

/**
 * Approves a queued application (or one that can't be filled automatically, to wait for the
 * apply runner), which confirms the question wordings its
 * answers were matched by (they stop showing "please check").
 *
 * @param catalog - A client that may change the shared question wordings: the service role (members only read them).
 */
export async function approveApplication(db: Db, catalog: Db, userId: string, applicationId: string): Promise<void> {
  const app = await getApplication(db, userId, z.string().uuid().parse(applicationId));
  if (!app) throw new ValidationError("That application is gone.");
  await transition(db, app.id, "approved", "user:approve");
  const wordings = new Map(
    app.questions
      .filter((x) => x.needs_check && x.question_id && x.answer_source !== "drafted")
      .map((x) => [normalize(x.question), x.question_id!]),
  );
  await confirmWordings(db, catalog, userId, wordings, app.id);
}

/** Applications whose answers can still change before they're sent. */
const BEFORE_SENDING: readonly AppStatus[] = ["queued", "needs_input", "manual"];

/**
 * Confirms question wordings you checked (wording → the catalog question it was matched to): later
 * applications stop flagging them, and so do your other unsent applications where the same wording was
 * matched to the same question. Drafted answers, yours, and AI judgments stay flagged.
 *
 * @returns How many other applications had answers marked checked.
 */
async function confirmWordings(db: Db, catalog: Db, userId: string, wordings: Map<string, string>, exceptApplicationId: string): Promise<number> {
  if (wordings.size === 0) return 0;
  for (const [text, questionId] of wordings) await confirmAlias(catalog, text, questionId);
  const same = (await listMatchedChecks(db, userId, BEFORE_SENDING)).filter(
    (r) => r.application_id !== exceptApplicationId && wordings.get(normalize(r.question)) === r.question_id,
  );
  await markChecked(db, same.map((r) => r.id));
  return new Set(same.map((r) => r.application_id)).size;
}

/** Skips an application with an optional reason, saved as a lesson when one is given. */
export async function skipApplication(
  db: Db,
  userId: string,
  applicationId: string,
  input: { reason?: string; lesson?: string; lessonScope?: string },
): Promise<void> {
  const app = await getApplication(db, userId, z.string().uuid().parse(applicationId));
  if (!app) throw new ValidationError("That application is gone.");
  const reason = input.reason?.trim().slice(0, 500) || null;
  await transition(db, app.id, "skipped", "user:skip", reason ? { reason } : undefined);
  if (input.lesson?.trim()) {
    await addLesson(db, userId, { rule: input.lesson, scope: input.lessonScope ?? "scoring", source: `Skipped ${app.job.title} at ${app.job.company_name}` });
  }
}

/**
 * Moves an application by hand (the board, or "I applied" on Apply yourself) to one of
 * {@link USER_MOVE_TARGETS}; the database still decides whether the move is allowed.
 *
 * @throws {@link ValidationError} for another target or a missing application.
 */
export async function moveApplication(db: Db, userId: string, applicationId: string, to: string): Promise<void> {
  const target = USER_MOVE_TARGETS.find((s) => s === to);
  if (!target) throw new ValidationError("Applications can only be moved to Submitted, Heard back, Interviewing, Offer, Rejected or Closed.");
  const app = await getApplication(db, userId, z.string().uuid().parse(applicationId));
  if (!app) throw new ValidationError("That application is gone.");
  if (app.status === target) return;
  await transition(db, app.id, target, "user:move");
}

/** Where each status can be moved by hand, for the board's drop targets and Move menu. */
export async function listUserMoves(db: Db): Promise<Record<string, AppStatus[]>> {
  const all = await listTransitions(db);
  return Object.fromEntries(
    Object.entries(all).map(([from, tos]) => [from, USER_MOVE_TARGETS.filter((s) => tos.includes(s))]),
  );
}
