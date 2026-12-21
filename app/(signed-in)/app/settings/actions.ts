"use server";

import { refresh } from "next/cache";
import { ownerContext } from "@/server/auth/require-owner";
import { APPLY_ATS, setPlatformMode } from "@/server/modules/apply/apply.service";
import { ValidationError } from "@/server/core/errors";
import { setPublicHandle, setPublicPageEnabled } from "@/server/modules/public-page/public-page.service";
import { setLinkedInResume } from "@/server/modules/apply/linkedin-resume";
import { setRunnerOff } from "@/server/modules/apply/runner-control";
import { removePushSubscription, savePushSubscription, sendPush, type BrowserSubscription } from "@/server/modules/notifications/push";
import { setDigestSettings } from "@/server/modules/notifications/notifications.service";
import { FOLLOW_UP_DAYS, RECRUITERS_PER_WEEK, saveOutreachSettings } from "@/server/modules/outreach/linkedin-outreach";
import { sendForwardingTest } from "@/server/modules/inbound/inbound.service";
import { appMailer } from "@/server/integrations/email/app-mail";
import { createServiceClient } from "@/server/db/service-client";
import { serverEnv } from "@/shared/env";
import type { FormMessageState } from "../../_components/form-message";

/** Turns one computer's runner off (it starts nothing new; what's open stays open) or back on; returns an error or null. */
export async function setRunnerOffAction(runnerId: string, off: boolean): Promise<string | null> {
  const { db, owner } = await ownerContext();
  try {
    await setRunnerOff(db, owner.id, String(runnerId), off === true);
  } catch (err) {
    if (err instanceof ValidationError) return err.message;
    throw err;
  }
  refresh();
  return null;
}

/** Chooses the resume LinkedIn applications send (field `onFile` = "true": the one on LinkedIn; else tailored). */
export async function setLinkedInResumeAction(formData: FormData) {
  const { db, owner } = await ownerContext();
  await setLinkedInResume(db, owner.id, formData.get("onFile") === "true");
  refresh();
}

/** Switches an apply platform between supervised and auto (fields `ats`, `mode`). */
export async function setPlatformModeAction(formData: FormData) {
  const { db, owner } = await ownerContext();
  const ats = String(formData.get("ats"));
  if (!(APPLY_ATS as readonly string[]).includes(ats)) return;
  await setPlatformMode(db, owner.id, ats, formData.get("mode") === "auto" ? "auto" : "supervised");
  refresh();
}

/** Turns the public status page on or off (form field `enabled` = "true" | "false"). */
export async function setPublicPageAction(formData: FormData) {
  const { db, owner } = await ownerContext();
  await setPublicPageEnabled(db, owner.id, formData.get("enabled") === "true");
  refresh();
}

/** State of the handle form: an error, or the saved handle. */
export type HandleState = { error?: string; saved?: string };

/** Sets the handle in the public page's address, /u/<handle> (form field `handle`). */
export async function setPublicHandleAction(_prev: HandleState, formData: FormData): Promise<HandleState> {
  const { db, owner } = await ownerContext();
  try {
    const saved = await setPublicHandle(db, owner.id, String(formData.get("handle") ?? ""));
    refresh();
    return { saved };
  } catch (err) {
    if (err instanceof ValidationError) return { error: err.message };
    throw err;
  }
}

/** Turns phone alerts on in this browser: saves its push subscription. */
export async function savePushSubscriptionAction(sub: BrowserSubscription, device: string): Promise<void> {
  const { db, owner } = await ownerContext();
  await savePushSubscription(db, owner.id, sub, device);
  refresh();
}

/** Turns phone alerts off in this browser. */
export async function removePushSubscriptionAction(endpoint: string): Promise<void> {
  const { db, owner } = await ownerContext();
  await removePushSubscription(db, owner.id, endpoint);
  refresh();
}

/** Sends a test alert to every browser alerts are on in; answers how many it reached. */
export async function sendTestPushAction(): Promise<number> {
  const { db, owner } = await ownerContext();
  return sendPush(db, owner.id, { title: "Jobrx alerts are on", body: "You'll hear here when the runner needs you, or a company writes back.", href: "/app/applying", tag: "test" });
}

/** State of the daily email form: an error, or that it saved. */
export type DigestState = { error?: string; saved?: boolean };

/** Saves the daily email: on or off, its time and time zone (fields `digest`, `digest_time`, `timezone`). */
export async function setDigestAction(_prev: DigestState, formData: FormData): Promise<DigestState> {
  const { db, owner } = await ownerContext();
  try {
    await setDigestSettings(db, owner.id, {
      digest: formData.get("digest") === "off" ? "off" : "daily",
      digest_time: String(formData.get("digest_time") ?? ""),
      timezone: String(formData.get("timezone") ?? ""),
    });
    refresh();
    return { saved: true };
  } catch (err) {
    if (err instanceof ValidationError) return { error: err.message };
    throw err;
  }
}

/** Sends the forwarding test to the application email (it should come back to the forwarding address). */
export async function sendForwardingTestAction(_prev: FormMessageState): Promise<FormMessageState> {
  const { owner } = await ownerContext();
  const env = serverEnv();
  try {
    // The service client for this user's own forwarding address and profile only.
    const to = await sendForwardingTest(createServiceClient(env), owner.id, appMailer(env));
    refresh();
    return { ok: `Sent to ${to}. Reload in a minute to see whether it came back.` };
  } catch (err) {
    if (err instanceof ValidationError) return { error: err.message };
    throw err;
  }
}

/** State of the LinkedIn outreach form: an error, or that it saved. */
export type OutreachState = { error?: string; saved?: boolean };

/** Saves your LinkedIn outreach: who to reach after you apply, your connection note and your message. */
export async function setOutreachAction(_prev: OutreachState, formData: FormData): Promise<OutreachState> {
  const { db, owner } = await ownerContext();
  try {
    await saveOutreachSettings(db, owner.id, {
      hiring_manager: formData.get("hiring_manager") === "on",
      recruiter: formData.get("recruiter") === "on",
      note: String(formData.get("note") ?? ""),
      message: String(formData.get("message") ?? ""),
      follow_up_note: String(formData.get("follow_up_note") ?? ""),
      follow_up_message: String(formData.get("follow_up_message") ?? ""),
      follow_up_days: Number(formData.get("follow_up_days") ?? FOLLOW_UP_DAYS),
      recruiters: formData.get("recruiters") === "on",
      recruiters_per_week: Number(formData.get("recruiters_per_week") ?? RECRUITERS_PER_WEEK),
      recruiters_agencies: formData.get("recruiters_agencies") === "on",
      recruiters_always: formData.getAll("recruiters_always").map(String),
      recruiters_never: formData.getAll("recruiters_never").map(String),
      recruiter_message: String(formData.get("recruiter_message") ?? ""),
    });
    refresh();
    return { saved: true };
  } catch (err) {
    if (err instanceof ValidationError) return { error: err.message };
    throw err;
  }
}
