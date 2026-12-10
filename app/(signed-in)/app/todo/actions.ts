"use server";

import { refresh } from "next/cache";
import { ownerContext } from "@/server/auth/require-owner";
import { catalogClient } from "@/server/db/catalog-client";
import { ValidationError } from "@/server/core/errors";
import { approveApplication, IllegalTransitionError, skipApplication } from "@/server/modules/applications/applications.service";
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
