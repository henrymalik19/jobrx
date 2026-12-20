"use server";

import { refresh } from "next/cache";
import { redirect } from "next/navigation";
import { after } from "next/server";
import { ownerContext } from "@/server/auth/require-owner";
import { catalogClient } from "@/server/db/catalog-client";
import type { Db } from "@/server/db/types";
import { isTabId, laneHref, laneItems, lanePosition, type TabId } from "../todo/lanes";
import { postedAt } from "@/server/modules/applications/todo-bulk";
import { createClaudeCaller, DRAFTING_MODEL } from "@/server/integrations/anthropic/claude";
import { ValidationError } from "@/server/core/errors";
import { answerQuestions, approveApplication, getApplication, IllegalTransitionError, moveApplication, skipApplication } from "@/server/modules/applications/applications.service";
import { retryApply } from "@/server/modules/apply/apply.service";
import { excludeCompany } from "@/server/modules/criteria/criteria.service";
import { ensureResume, rebuildResume, redraftAnswer } from "@/server/modules/prepare/prepare.service";
import { draftHiringManager, updateHiringManager, type HiringManagerChange } from "@/server/modules/outreach/outreach.service";
import { actOnContact, type ContactAction } from "@/server/modules/outreach/linkedin-outreach";
import type { FormMessageState } from "../../_components/form-message";

const text = (formData: FormData, name: string) => String(formData.get(name) ?? "");

/** Saves a group of answers (fields named answer:<question id>) with one Save. */
export async function answerQuestionsAction(_prev: FormMessageState, formData: FormData): Promise<FormMessageState> {
  const { db, owner } = await ownerContext();
  const answers = [...formData.entries()]
    .filter(([key]) => key.startsWith("answer:"))
    .map(([key, value]) => ({ questionId: key.slice("answer:".length), answer: String(value) }));
  try {
    const applicationId = text(formData, "application_id");
    const result = await answerQuestions(db, catalogClient(), owner.id, { applicationId, answers, confirmUnchanged: formData.get("confirm") === "1" });
    // Ready to review now: its resume is made from your profile as it is, after this response.
    if (result.movedToReview && !result.reapproved) {
      after(() => ensureResume({ db, userId: owner.id, call: createClaudeCaller(DRAFTING_MODEL) }, applicationId).catch(() => undefined));
    }
    refresh();
    if (result.reapproved) return { ok: `${result.note} Nothing else is blocking it: approved again, back to the apply runner.` };
    return { ok: result.movedToReview ? `${result.note} Nothing else is blocking it: moved to Review.` : result.note };
  } catch (err) {
    if (err instanceof ValidationError) return { error: err.message };
    throw err;
  }
}

/** After deciding on an application opened from a To do lane: the one after where it stood, as the lane is now, else the lane. */
async function nextInLane(db: Db, userId: string, lane: TabId, applicationId: string): Promise<string> {
  const app = await getApplication(db, userId, applicationId, { fresh: true });
  const next = app ? lanePosition(lane, await laneItems(db, userId, lane), { ...app, posted: postedAt(app) }).next : null;
  return next ? laneHref(next, lane) : `/app/todo?tab=${lane}`;
}

/** The To do lane a decision was made from (a hidden field), or null. */
function laneFrom(formData: FormData): TabId | null {
  const lane = formData.get("lane");
  return isTabId(lane) ? lane : null;
}

/** Approves a queued application; from a To do lane, goes on to the next one in it. */
export async function approveAction(_prev: FormMessageState, formData: FormData): Promise<FormMessageState> {
  const { db, owner } = await ownerContext();
  const applicationId = text(formData, "application_id");
  const lane = laneFrom(formData);
  try {
    // Approving doesn't wait for a resume: the runner has one made just before it fills the form when it's
    // missing or out of date with your profile (and the prepare run makes them while it isn't running).
    await approveApplication(db, catalogClient(), owner.id, applicationId);
  } catch (err) {
    if (err instanceof ValidationError || err instanceof IllegalTransitionError) return { error: err.message };
    throw err;
  }
  redirect(lane ? await nextInLane(db, owner.id, lane, applicationId) : "/app/todo?tab=ready");
}

/** Sends an application the apply runner handed back to it again. */
export async function retryApplyAction(_prev: FormMessageState, formData: FormData): Promise<FormMessageState> {
  const { db, owner } = await ownerContext();
  try {
    await retryApply(db, owner.id, text(formData, "application_id"));
  } catch (err) {
    if (err instanceof ValidationError || err instanceof IllegalTransitionError) return { error: err.message };
    throw err;
  }
  refresh();
  return { ok: "Sent back to the apply runner; it picks it up within 20 seconds while it's running." };
}

/**
 * Moves an application by hand (board drag, Move menu, "I applied"); returns an error message or null.
 * Moving a stuck one back to Approved sends it to the apply runner again.
 */
export async function moveApplicationAction(applicationId: string, to: string): Promise<string | null> {
  const { db, owner } = await ownerContext();
  try {
    if (to === "approved") await retryApply(db, owner.id, applicationId);
    else await moveApplication(db, owner.id, applicationId, to);
  } catch (err) {
    if (err instanceof ValidationError) return err.message;
    if (err instanceof IllegalTransitionError) return "That move isn't allowed from its current status.";
    throw err;
  }
  refresh();
  return null;
}

/** Skips an application, with an optional reason and lesson, and optionally never matches its company again. */
export async function skipAction(_prev: FormMessageState, formData: FormData): Promise<FormMessageState> {
  const { db, owner } = await ownerContext();
  const applicationId = text(formData, "application_id");
  const lane = laneFrom(formData);
  try {
    await skipApplication(db, owner.id, applicationId, {
      reason: text(formData, "reason"),
      lesson: text(formData, "lesson"),
      lessonScope: text(formData, "lesson_scope") || "scoring",
    });
    if (formData.get("exclude_company") === "on") await excludeCompany(db, owner.id, text(formData, "company"));
  } catch (err) {
    if (err instanceof ValidationError || err instanceof IllegalTransitionError) return { error: err.message };
    throw err;
  }
  redirect(lane ? await nextInLane(db, owner.id, lane, applicationId) : text(formData, "back") || "/app/todo");
}

/** Redrafts one answer with AI, with optional guidance for this answer. */
export async function redraftAction(_prev: FormMessageState, formData: FormData): Promise<FormMessageState> {
  const { db, owner } = await ownerContext();
  try {
    await redraftAnswer({
      db,
      userId: owner.id,
      call: createClaudeCaller(DRAFTING_MODEL),
      applicationId: text(formData, "application_id"),
      questionId: text(formData, "draft_question") || text(formData, "question_id"),
      guidance: text(formData, `guidance:${text(formData, "draft_question")}`) || text(formData, "guidance"),
    });
  } catch (err) {
    if (err instanceof ValidationError) return { error: err.message };
    throw err;
  }
  refresh();
  return { ok: "New draft below. Check it, then save." };
}

/** Tailors an application's resume again from your profile as it is now. */
export async function rebuildResumeAction(_prev: FormMessageState, formData: FormData): Promise<FormMessageState> {
  const { db, owner } = await ownerContext();
  try {
    const kind = await rebuildResume({ db, userId: owner.id, call: createClaudeCaller(DRAFTING_MODEL) }, text(formData, "application_id"));
    refresh();
    return { ok: kind === "tailored" ? "Rebuilt from your profile." : "Rebuilt, untailored: tailoring didn't pass the fact check." };
  } catch (err) {
    if (err instanceof ValidationError) return { error: err.message };
    throw err;
  }
}

/** Drafts who to reach about a sent application and the note and email to them; returns an error message or null. */
export async function draftHiringManagerAction(applicationId: string): Promise<string | null> {
  const { db, owner } = await ownerContext();
  try {
    await draftHiringManager({ db, userId: owner.id, call: createClaudeCaller(DRAFTING_MODEL) }, applicationId);
  } catch (err) {
    if (err instanceof ValidationError) return err.message;
    throw err;
  }
  refresh();
  return null;
}

/** Names the hiring manager you found, or marks the note sent, answered, skipped or open again; returns an error message or null. */
export async function updateHiringManagerAction(applicationId: string, change: HiringManagerChange): Promise<string | null> {
  const { db, owner } = await ownerContext();
  try {
    await updateHiringManager(db, owner.id, applicationId, change);
  } catch (err) {
    if (err instanceof ValidationError) return err.message;
    throw err;
  }
  refresh();
  return null;
}

/**
 * Does what you asked with a person to reach on LinkedIn: Fill in (the runner fills in the request or message),
 * Send (the runner presses Send), Cancel, Skip, edits, or marks it done by hand; returns an error message or null.
 */
export async function linkedinContactAction(id: string, change: ContactAction): Promise<string | null> {
  const { db, owner } = await ownerContext();
  try {
    await actOnContact(db, owner.id, id, change);
  } catch (err) {
    if (err instanceof ValidationError) return err.message;
    throw err;
  }
  refresh();
  return null;
}
