"use server";

import { refresh } from "next/cache";
import { ZodError } from "zod";
import { ownerContext } from "@/server/auth/require-owner";
import { catalogClient } from "@/server/db/catalog-client";
import { ValidationError } from "@/server/core/errors";
import { approveApplication, IllegalTransitionError, skipApplication } from "@/server/modules/applications/applications.service";
import { answerOnce, decideMany, skipOldReady, undoSkips, type Skipped } from "@/server/modules/applications/todo-bulk";
import { fillFollowUp, markFollowUp } from "@/server/modules/outreach/follow-ups";
import { connectRecruiters, helloRecruiter, skipRecruiters } from "@/server/modules/outreach/recruiters";
import { actOnContact } from "@/server/modules/outreach/linkedin-outreach";
import type { EmailKind } from "@/server/modules/tracking/classify";
import { dismissEmail, linkEmail } from "@/server/modules/tracking/tracking.service";
import { setRoleChoice } from "@/server/modules/discovery/paraform-lists";
import { setRecruiterMessage } from "@/server/modules/outreach/outreach.service";

/** Links an email to an application (saying what it is, for an unsorted one) and moves it; returns an error message or null. */
export async function linkEmailAction(emailId: string, applicationId: string, kind?: EmailKind): Promise<string | null> {
  const { db, owner } = await ownerContext();
  try {
    await linkEmail(db, catalogClient(), owner.id, emailId, applicationId, kind);
  } catch (err) {
    if (err instanceof ValidationError) return err.message;
    if (err instanceof IllegalTransitionError) return "Linked, but that application can't move that way from its current status.";
    throw err;
  }
  refresh();
  return null;
}

/** Marks an unmatched email as not about any application. */
export async function dismissEmailAction(emailId: string): Promise<void> {
  const { db, owner } = await ownerContext();
  await dismissEmail(db, owner.id, emailId);
  refresh();
}


/** Approves an application from its To do row (as Approve on its page does); returns an error message or null. */
export async function quickApproveAction(applicationId: string): Promise<string | null> {
  const { db, owner } = await ownerContext();
  try {
    // As on its page: the runner brings the resume up to date just before it fills the form.
    await approveApplication(db, catalogClient(), owner.id, applicationId);
  } catch (err) {
    if (err instanceof ValidationError) return err.message;
    if (err instanceof IllegalTransitionError) return "It can't be approved from where it is now.";
    throw err;
  }
  refresh();
  return null;
}

/** Skips an application from its To do row, without a reason; returns an error message or null. */
export async function quickSkipAction(applicationId: string): Promise<string | null> {
  const { db, owner } = await ownerContext();
  try {
    await skipApplication(db, owner.id, applicationId, { reason: "", lesson: "", lessonScope: "scoring" });
  } catch (err) {
    if (err instanceof ValidationError) return err.message;
    if (err instanceof IllegalTransitionError) return "It can't be skipped from where it is now.";
    throw err;
  }
  refresh();
  return null;
}

/** Adds a role from a recruiter's list (prepare makes its application) or marks it Not for me; returns an error message or null. */
export async function recruiterRoleAction(roleId: string, choice: "add" | "dismiss"): Promise<string | null> {
  const { db, owner } = await ownerContext();
  try {
    await setRoleChoice(db, owner.id, roleId, choice);
  } catch (err) {
    if (err instanceof ValidationError) return err.message;
    throw err;
  }
  refresh();
  return null;
}

/** Marks a recruiter's LinkedIn message replied or not for you, or asks for an application to its job; returns an error message or null. */
export async function recruiterMessageAction(id: string, action: "replied" | "dismissed" | "want"): Promise<string | null> {
  const { db, owner } = await ownerContext();
  try {
    await setRecruiterMessage(db, owner.id, id, action);
  } catch (err) {
    if (err instanceof ValidationError) return err.message;
    throw err;
  }
  refresh();
  return null;
}

/** Approves or skips the applications ticked in Ready to approve; returns a note, or an error. */
export async function decideManyAction(ids: string[], decision: "approve" | "skip"): Promise<{ ok?: string; error?: string }> {
  const { db, owner } = await ownerContext();
  try {
    const { done, failed } = await decideMany(db, catalogClient(), owner.id, ids, decision);
    refresh();
    const verb = decision === "approve" ? "Approved" : "Skipped";
    const note = `${verb} ${done}.${decision === "approve" && done ? " The apply runner takes them in order." : ""}`;
    return failed ? { ok: `${note} ${failed} had already moved on, so ${failed === 1 ? "it was" : "they were"} left as ${failed === 1 ? "it is" : "they are"}.` } : { ok: note };
  } catch (err) {
    if (err instanceof ZodError) return { error: err.issues[0]?.message ?? "Pick at least one." };
    throw err;
  }
}

/** Skips every application in Ready to approve whose posting is old; returns them, for Undo. */
export async function skipOldAction(): Promise<Skipped[]> {
  const { db, owner } = await ownerContext();
  const skipped = await skipOldReady(db, owner.id, new Date());
  refresh();
  return skipped;
}

/** Puts the applications Skip old skipped back; returns how many came back. */
export async function undoSkipAction(items: Skipped[]): Promise<number> {
  const { db, owner } = await ownerContext();
  const back = await undoSkips(db, owner.id, items);
  refresh();
  return back;
}

/** Answer once: answers repeated questions on every application asking them; returns a note, or an error. */
export async function answerOnceAction(answers: { key: string; answer: string }[]): Promise<{ ok?: string; error?: string }> {
  const { db, owner } = await ownerContext();
  try {
    const { answered, moved } = await answerOnce(db, catalogClient(), owner.id, answers);
    refresh();
    const filled = `Filled ${answered} ${answered === 1 ? "answer" : "answers"}`;
    return { ok: moved ? `${filled}; ${moved} ${moved === 1 ? "application" : "applications"} moved to Ready to approve.` : `${filled}.` };
  } catch (err) {
    if (err instanceof ValidationError) return { error: err.message };
    throw err;
  }
}

/** Follow up: the runner fills in your follow-up (as you left it) on their profile; returns an error message or null. */
export async function followUpFillAction(contactId: string, text: string): Promise<string | null> {
  const { db, owner } = await ownerContext();
  try {
    await fillFollowUp(db, owner.id, contactId, text);
  } catch (err) {
    if (err instanceof ValidationError) return err.message;
    throw err;
  }
  refresh();
  return null;
}

/** Follow up: you sent it yourself, or pass on this application; returns an error message or null. */
export async function followUpMarkAction(applicationId: string, outcome: "sent" | "skipped", contactId?: string): Promise<string | null> {
  const { db, owner } = await ownerContext();
  try {
    await markFollowUp(db, owner.id, applicationId, outcome, contactId);
  } catch (err) {
    if (err instanceof ValidationError) return err.message;
    throw err;
  }
  refresh();
  return null;
}

/** Follow up: presses Send on what the runner filled in, or takes it back; returns an error message or null. */
export async function followUpRunnerAction(contactId: string, action: "send" | "cancel"): Promise<string | null> {
  const { db, owner } = await ownerContext();
  try {
    await actOnContact(db, owner.id, contactId, { action });
  } catch (err) {
    if (err instanceof ValidationError) return err.message;
    throw err;
  }
  refresh();
  return null;
}

/** Recruiters to meet: what you did, run with an error message (or null) back. */
async function meet(fn: (db: Awaited<ReturnType<typeof ownerContext>>["db"], userId: string) => Promise<unknown>): Promise<string | null> {
  const { db, owner } = await ownerContext();
  try {
    await fn(db, owner.id);
  } catch (err) {
    if (err instanceof ValidationError) return err.message;
    throw err;
  }
  refresh();
  return null;
}

/** Recruiters to meet: the runner fills in plain connection requests to these. */
export async function meetConnectAction(contactIds: string[]): Promise<string | null> {
  return meet((db, userId) => connectRecruiters(db, userId, contactIds));
}

/** Recruiters to meet: pass on these companies this week. */
export async function meetSkipAction(targetIds: string[]): Promise<string | null> {
  return meet((db, userId) => skipRecruiters(db, userId, targetIds));
}

/** Recruiters to meet: the runner fills in your hello (as you left it) to someone who accepted. */
export async function meetHelloAction(contactId: string, message: string): Promise<string | null> {
  return meet((db, userId) => helloRecruiter(db, userId, contactId, message));
}

/** Recruiters to meet: you sent it yourself (the request, or your hello). */
export async function meetSentAction(contactId: string): Promise<string | null> {
  return meet((db, userId) => actOnContact(db, userId, contactId, { action: "sent" }));
}
