// M6 email tracking against a local Supabase, with a fake inbox and Claude:
//   - a confirmation confirms the application and is kept as evidence
//   - a matched rejection rejects it (nothing in the mailbox is moved or marked: tracking only reads)
//   - an email the rules can't sort is sorted by Claude (an interview invite)
//   - one approved application a confirmation names is marked submitted, then confirmed
//   - an email naming a company you applied to twice, without the title, is left unmatched
//   - the digest's own mail is skipped, and a second run reads nothing twice
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { createClient } from "@supabase/supabase-js";
import type { Db } from "@/server/db/types";
import type { StructuredCall } from "@/server/integrations/anthropic/claude";
import type { InboxMail } from "@/server/integrations/email/inbox";
import { forgetOldEmails, linkEmail, listApplicationEmails, listUnsortedEmails, runTrackEmail } from "@/server/modules/tracking/tracking.service";
import type {} from "./setup";
import { setUserSettings, testUser } from "./users";

const { url: URL, serviceRoleKey: SERVICE } = inject("supabase");
const db = createClient(URL, SERVICE, { auth: { persistSession: false } }) as unknown as Db;

const tag = randomUUID().slice(0, 8);
let userId = "";
let cleanupUser = async () => {};
let restoreSettings = async () => {};
const jobIds: string[] = [];
const apps: Record<string, string> = {};
const now = new Date();
const ago = (min: number) => new Date(now.getTime() - min * 60_000);

/** An application at `company` for `title`, `status`, applied a day ago. */
async function addApp(key: string, company: string, title: string, status: string) {
  const { data: job } = await db
    .from("jobs")
    .insert({ company_name: company, source: "greenhouse", external_id: `${tag}${key}`, url: `https://example.test/${tag}/${key}`, title, dedup_key: `${tag}-track-${key}` })
    .select("id")
    .single();
  jobIds.push(job!.id);
  const { data, error } = await db
    .from("applications")
    .insert({ user_id: userId, job_id: job!.id, status, submitted_at: status === "submitted" ? ago(24 * 60).toISOString() : null })
    .select("id")
    .single();
  if (error) throw new Error(error.message);
  apps[key] = data!.id;
}

const mail = (id: string, subject: string, text: string, extra: Partial<InboxMail> = {}): InboxMail => ({
  messageId: `<${tag}-${id}@mail.test>`,
  receivedAt: ago(30),
  fromAddress: "no-reply@us.greenhouse-mail.io",
  fromName: "",
  subject,
  text,
  headers: {},
  ...extra,
});

const inbox: InboxMail[] = [];
// Claude sorts the email the rules can't (a recruiter's note about a call) and confirms rejections.
const calls: string[] = [];
const call: StructuredCall = async ({ user }) => {
  const kind = /unfortunately/i.test(user) ? "rejection" : /minutes this week/i.test(user) ? "interview" : "confirmation";
  calls.push(kind);
  return {
    output: { kind, reason: kind === "interview" ? "asks to set a time to talk" : `reads as a ${kind}` },
    model: "claude-haiku-5-5",
    usage: { input_tokens: 100, output_tokens: 20 },
  } as never;
};
const deps = () => ({
  db,
  userId,
  call,
  readMail: async () => inbox,
});

async function status(key: string) {
  const { data } = await db.from("applications").select("status").eq("id", apps[key]).single();
  return data!.status;
}

beforeAll(async () => {
  ({ id: userId, cleanup: cleanupUser } = await testUser(db));
  restoreSettings = await setUserSettings(db, userId, { job_inbox: { address: "jobs@example.test" } });
  await db.from("emails").delete().eq("user_id", userId);
  await addApp("conf", `Confco ${tag}`, "Backend Engineer", "submitted");
  await addApp("rej", `Rejco ${tag}`, "Platform Engineer", "submitted");
  await addApp("int", `Talkco ${tag}`, "SRE", "submitted");
  await addApp("appr", `Lateco ${tag}`, "Data Engineer", "approved");
  await addApp("twin1", `Twinco ${tag}`, "Backend Engineer", "submitted");
  await addApp("twin2", `Twinco ${tag}`, "Product Designer", "submitted");
  await addApp("late", `Pinco ${tag}`, "Ads Engineer", "submitted");
  await addApp("odd", `Oddco ${tag}`, "Platform Engineer", "submitted");
  inbox.push(
    mail("c", `Thank you for applying to Confco ${tag}`, "We have received your application for Backend Engineer."),
    mail("r", `Your application to Rejco ${tag}`, "Thank you for applying. Unfortunately, we have decided to move forward with other candidates."),
    mail("i", "Quick question", `Hi! I'm a recruiter at Talkco ${tag}. Would you have 20 minutes this week?`, { fromAddress: "sam@talkco.test", fromName: "Sam" }),
    mail("a", `Thank you for applying to Lateco ${tag}`, "We have received your application."),
    mail("t", `Thank you for applying to Twinco ${tag}`, "We received your application."),
    mail("d", "[Autopilot] 2 ready to review", "Digest", { fromAddress: "jobs@example.test", headers: { "x-autopilot": "notify" } }),
  );
});

afterAll(async () => {
  await db.from("notifications").delete().eq("user_id", userId).like("dedupe_key", `email:<${tag}-%`);
  await db.from("emails").delete().eq("user_id", userId);
  await db.from("applications").delete().in("job_id", jobIds);
  await db.from("jobs").delete().in("id", jobIds);
  await db.from("worker_runs").delete().eq("worker", "track_email").eq("user_id", userId);
  await db.from("llm_calls").delete().eq("user_id", userId).eq("purpose", "track_email");
  await restoreSettings();
  await cleanupUser();
});

describe("track_email", () => {
  it("moves the applications the inbox is about", async () => {
    const { counts } = await runTrackEmail(deps());
    expect(counts).toMatchObject({ read: 6, new: 5, matched: 4, moved: 4, unmatched: 1 });

    expect(await status("conf")).toBe("confirmed");
    const { data: evidence } = await db.from("application_evidence_items").select("kind, email_message_id").eq("application_id", apps.conf);
    expect(evidence).toEqual([{ kind: "confirmation_email", email_message_id: `<${tag}-c@mail.test>` }]);

    expect(await status("rej")).toBe("rejected");
    // Claude confirmed the rejection the rules found before it moved anything.
    expect(calls).toContain("rejection");
    const { data: rejReason } = await db.from("emails").select("reason").eq("message_id", `<${tag}-r@mail.test>`).single();
    expect(rejReason!.reason).toMatch(/^Claude: reads as a rejection/);
    const { data: rejection } = await db.from("emails").select("application_id").eq("message_id", `<${tag}-r@mail.test>`).single();
    expect(rejection).toEqual({ application_id: apps.rej });

    expect(await status("int")).toBe("interviewing");
    // You hear about the interview invite, the rejection and the email it couldn't place; receipts aren't news.
    const { data: told } = await db.from("notifications").select("kind").eq("user_id", userId).like("dedupe_key", `email:<${tag}-%`);
    expect(told!.map((n) => n.kind).sort()).toEqual(["email_to_sort", "interview", "rejection"]);
    expect(await status("appr")).toBe("confirmed");
    expect([await status("twin1"), await status("twin2")]).toEqual(["submitted", "submitted"]);
    const { data: twin } = await db.from("emails").select("application_id, match_confidence, classification").eq("message_id", `<${tag}-t@mail.test>`).single();
    expect(twin).toEqual({ application_id: null, match_confidence: 0.5, classification: "confirmation" });
  });

  it("reads LinkedIn's receipts as receipts, correcting a receipt once taken for an alert", async () => {
    await addApp("li", `Linkco ${tag}`, "Staff Engineer", "submitted");
    await addApp("li2", `Oldlinkco ${tag}`, "Lead Engineer", "submitted");
    // Saved by an earlier run as a job alert (LinkedIn's sender), still in the inbox.
    await db.from("emails").insert({
      user_id: userId, message_id: `<${tag}-li2@mail.test>`, received_at: ago(240).toISOString(), from_addr: "LinkedIn <jobs-noreply@linkedin.com>",
      subject: `Your application to Lead Engineer at Oldlinkco ${tag}`, snippet: `Your application was sent to Oldlinkco ${tag}.`, classification: "job_alert", reason: "rules",
    });
    const li = { fromAddress: "jobs-noreply@linkedin.com", fromName: "LinkedIn" };
    const fresh = [
      mail("li", `Your application to Staff Engineer at Linkco ${tag}`, `Your application was sent to Linkco ${tag}. Staff Engineer · Remote`, li),
      mail("alert", "30+ new jobs for you", "Senior Engineer at ...", { fromAddress: "jobalerts-noreply@linkedin.com", fromName: "LinkedIn Job Alerts" }),
    ];
    await runTrackEmail({ ...deps(), readMail: async () => fresh });
    expect(await status("li")).toBe("confirmed");
    expect(await status("li2")).toBe("confirmed");
    const { data: alert } = await db.from("emails").select("classification").eq("message_id", `<${tag}-alert@mail.test>`).single();
    expect(alert).toEqual({ classification: "job_alert" });
  });

  it("reads nothing twice", async () => {
    const { counts } = await runTrackEmail(deps());
    expect(counts).toMatchObject({ read: 6, new: 0, moved: 0 });
  });

  it("reads again an email saved as other that a rule now places", async () => {
    // Saved by an earlier run with no rule for its wording and no Claude to sort it.
    const pin = mail("p", `Your application for Ads Engineer at Pinco ${tag}`, `Thank you for your interest in joining the Pinco ${tag} team!`, { receivedAt: ago(120) });
    await db.from("emails").insert({ user_id: userId, message_id: pin.messageId, received_at: pin.receivedAt.toISOString(), from_addr: pin.fromAddress, subject: pin.subject, snippet: pin.text, classification: "other", reason: "no Claude to sort it" });
    inbox.push(pin);
    const { counts } = await runTrackEmail(deps());
    expect(counts).toMatchObject({ new: 1, moved: 1 });
    expect(await status("late")).toBe("confirmed");
    const { data } = await db.from("emails").select("classification").eq("message_id", pin.messageId);
    expect(data).toEqual([{ classification: "confirmation" }]);
  });

  it("lists employer mail it couldn't sort, and links it once you say what it is", async () => {
    // From an ATS with wording no rule knows, saved while there was no Claude.
    const { data: row } = await db
      .from("emails")
      .insert({ user_id: userId, message_id: `<${tag}-odd@mail.test>`, received_at: ago(60).toISOString(), from_addr: "no-reply@us.greenhouse-mail.io", subject: `Oddco ${tag} update`, snippet: "We wanted to let you know where things stand.", classification: "other", reason: "no Claude to sort it" })
      .select("id")
      .single();
    const tracked = [{ id: apps.odd, status: "submitted", company: `Oddco ${tag}`, title: "Platform Engineer", submittedAt: null }];
    expect((await listUnsortedEmails(db, userId, tracked)).map((e) => e.id)).toContain(row!.id);

    await expect(linkEmail(db, db, userId, row!.id, apps.odd)).rejects.toThrow(/what the email says/);
    expect(await linkEmail(db, db, userId, row!.id, apps.odd, "rejection")).toBe("rejected");
    expect((await listUnsortedEmails(db, userId, tracked)).map((e) => e.id)).not.toContain(row!.id);
    expect((await listApplicationEmails(db, userId, apps.odd)).map((e) => [e.id, e.kind])).toEqual([[row!.id, "rejection"]]);

  });
});

describe("forgetting old emails", () => {
  it("forgets unsorted emails after 30 days and unlinked ones after 60, keeping those linked to an application", async () => {
    const day = 24 * 60;
    const { data: linkedApp } = await db.from("applications").select("id").eq("user_id", userId).limit(1).single();
    const row = (key: string, daysAgo: number, classification: string, applicationId: string | null = null) => ({
      user_id: userId, message_id: `<forget-${key}-${randomUUID()}@test>`, received_at: ago(daysAgo * day).toISOString(),
      from_addr: "someone@example.test", subject: key, snippet: key, classification, application_id: applicationId,
    });
    const { data } = await db
      .from("emails")
      .insert([
        row("other-old", 31, "other"),
        row("other-recent", 10, "other"),
        row("rejection-unlinked-45", 45, "rejection"),
        row("rejection-unlinked-61", 61, "rejection"),
        row("linked-old", 90, "other", linkedApp!.id),
      ])
      .select("id, subject");
    const forgotten = await forgetOldEmails(db, userId, now);
    const { data: left } = await db.from("emails").select("subject").in("id", data!.map((r) => r.id));
    await db.from("emails").delete().in("id", data!.map((r) => r.id));
    expect(forgotten).toBeGreaterThanOrEqual(2);
    expect(left!.map((r) => r.subject).sort()).toEqual(["linked-old", "other-recent", "rejection-unlinked-45"]);
  });
});

describe("rechecking recent emails", () => {
  it("corrects a receipt the rules took for a rejection, and ties one it couldn't match", async () => {
    // A receipt saved as a rejection by the old rules: its application went to Rejected.
    await addApp("misread", `Misreadco ${tag}`, "Platform Engineer", "submitted");
    await db.rpc("transition_application", { p_application_id: apps.misread, p_to: "rejected", p_cause: "email:rejection" });
    await db.from("emails").insert({
      user_id: userId, message_id: `<${tag}-misread@mail.test>`, received_at: ago(90).toISOString(), from_addr: "no-reply@ashbyhq.com",
      subject: `Thanks for applying to Misreadco ${tag}!`,
      snippet: `Thanks for applying to our Platform Engineer role! If you're not selected to move forward, please know this doesn't reflect your experience.`,
      classification: "rejection", application_id: apps.misread, reason: "rules",
    });
    // A receipt naming "X & Y Labs" that couldn't be tied to the application saved as "X and Y Labs".
    await addApp("amp", `Ampco and Partners ${tag}`, "Backend Engineer", "submitted");
    await db.from("emails").insert({
      user_id: userId, message_id: `<${tag}-amp@mail.test>`, received_at: ago(60).toISOString(), from_addr: "noreply@talent.ampco.test",
      subject: `Thanks for your interest in Ampco & Partners ${tag}, Malik!`,
      snippet: `Thank you for taking the time to apply to Ampco & Partners ${tag}! We will reach out if your experience is a strong match.`,
      classification: "confirmation", application_id: null, reason: "Claude: a receipt",
    });

    const { counts } = await runTrackEmail({ ...deps(), readMail: async () => [] });
    expect(counts.rechecked).toBeGreaterThanOrEqual(2);
    expect(await status("misread")).toBe("confirmed");
    expect(await status("amp")).toBe("confirmed");
    const { data: fixed } = await db.from("emails").select("classification, application_id").eq("message_id", `<${tag}-amp@mail.test>`).single();
    expect(fixed).toEqual({ classification: "confirmation", application_id: apps.amp });
  });

  it("has Claude read every email but codes and job alerts, and reads one it can't sort again next run", async () => {
    await addApp("nope", `Nopeco ${tag}`, "Full-Stack Engineer", "submitted");
    await addApp("flaky", `Flakyco ${tag}`, "Data Engineer", "submitted");
    const fresh = [
      // The rules read a receipt: it thanks you for your interest. Claude reads the no.
      mail("nope", `Your application at Nopeco ${tag}`, `Thank you for your interest in Nopeco ${tag}. Unfortunately the team is going in another direction.`),
      mail("flaky", `Thank you for applying to Flakyco ${tag}`, "We have received your application."),
      mail("alert2", "Senior Engineer at Acme and 9 more jobs", "Jobs you may be interested in", { fromAddress: "jobalerts-noreply@linkedin.com" }),
    ];
    const asked: string[] = [];
    const picky: StructuredCall = async (input) => {
      asked.push(input.user);
      if (input.user.includes("Flakyco")) return { output: null, error: "overloaded", model: "claude-haiku-5-5", usage: { input_tokens: 0, output_tokens: 0 } } as never;
      return call(input);
    };
    const { counts } = await runTrackEmail({ ...deps(), call: picky, readMail: async () => fresh });
    expect(await status("nope")).toBe("rejected");
    const { data: nope } = await db.from("emails").select("reason").eq("message_id", `<${tag}-nope@mail.test>`).single();
    expect(nope!.reason).toMatch(/^Claude: reads as a rejection; rules said confirmation/);
    // Claude failed: not guessed, not saved; tried again next run.
    expect(counts.deferred).toBe(1);
    expect(await status("flaky")).toBe("submitted");
    const { data: flaky } = await db.from("emails").select("id").eq("message_id", `<${tag}-flaky@mail.test>`);
    expect(flaky).toEqual([]);
    // The job board's alert is sorted by its sender, without asking Claude.
    expect(asked.some((u) => u.includes("9 more jobs"))).toBe(false);
  });

  it("imports a recruiter's Paraform list an email links to, once, and still sorts the email", async () => {
    const recruiter = mail("pf", "A role that looks close", "Hi, a role came up: https://www.paraform.com/lists/cmxlist00000000000000000a Click Interested.", { fromAddress: "marc@agency.test" });
    const imported: [string, string][] = [];
    const importList = async (listId: string, subject: string) => {
      imported.push([listId, subject]);
      return 2;
    };
    let rechecked = 0;
    const recheckLists = async () => {
      rechecked++;
      return 0;
    };
    const { counts } = await runTrackEmail({ ...deps(), readMail: async () => [recruiter], importList, recheckLists });
    expect(imported).toEqual([["cmxlist00000000000000000a", "A role that looks close"]]);
    expect(counts.recruiter_roles).toBe(2);
    expect(rechecked).toBe(1);
    const { data } = await db.from("emails").select("id").eq("message_id", `<${tag}-pf@mail.test>`);
    expect(data).toHaveLength(1);
    // Read again: not imported twice.
    await runTrackEmail({ ...deps(), readMail: async () => [recruiter], importList, recheckLists });
    expect(imported).toHaveLength(1);
  });

  it("hands a recruiter's LinkedIn message to outreach, reads it again when that fails, and checks follow-ups", async () => {
    const message = mail("in1", "Staff Engineer at Acme", "Hi, a role for you.", { fromAddress: "inmail-hit-reply@linkedin.com", fromName: "Jordan Reyes" });
    const results: ("saved" | "failed")[] = ["failed", "saved"];
    const given: string[] = [];
    const recruiterMessage = async (m: InboxMail) => {
      given.push(m.messageId);
      return results.shift()!;
    };
    let followUps = 0;
    const first = await runTrackEmail({ ...deps(), readMail: async () => [message], recruiterMessage, followUps: async () => ++followUps });
    expect(first.counts).toMatchObject({ deferred: 1, follow_ups: 1 });
    expect((await db.from("emails").select("id").eq("message_id", message.messageId)).data).toEqual([]);
    const second = await runTrackEmail({ ...deps(), readMail: async () => [message], recruiterMessage });
    expect(second.counts.recruiter_messages).toBe(1);
    expect(given).toEqual([message.messageId, message.messageId]);
    // The email itself is still kept, as LinkedIn's (an alert), without asking Claude.
    const { data } = await db.from("emails").select("classification").eq("message_id", message.messageId).single();
    expect(data!.classification).toBe("job_alert");
  });
});
