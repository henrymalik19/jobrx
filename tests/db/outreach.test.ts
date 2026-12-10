// Outreach against a local Supabase, with a fake Claude:
//   - a recruiter's LinkedIn message is saved once with Claude's reply, its posting's board followed; the job is
//     linked once found, and asking for an application makes it a job prepare takes whatever its score
//   - a message that isn't about a job isn't saved; one Claude couldn't read is left to read again
//   - a sent application's hiring manager: drafted (a note cut to LinkedIn's limit), named, marked sent with a
//     follow-up reminder that comes once; not drafted for an application not sent yet
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { createClient } from "@supabase/supabase-js";
import type { Db } from "@/server/db/types";
import type { StructuredCall } from "@/server/integrations/anthropic/claude";
import type { InboxMail } from "@/server/integrations/email/inbox";
import {
  draftHiringManager,
  getHiringManager,
  listRecruiterMessages,
  messageWaiting,
  remindFollowUps,
  saveRecruiterMessage,
  setRecruiterMessage,
  updateHiringManager,
  wantedMessageJobIds,
} from "@/server/modules/outreach/outreach.service";
import type {} from "./setup";
import { testUser } from "./users";

const { url: URL, serviceRoleKey: SERVICE } = inject("supabase");
const db = createClient(URL, SERVICE, { auth: { persistSession: false } }) as unknown as Db;

const tag = randomUUID().slice(0, 8);
let userId = "";
let cleanupUser = async () => {};
const jobIds: string[] = [];
const appIds: string[] = [];

const inmail = (id: string, body: string): InboxMail => ({
  messageId: `<${tag}-${id}@linkedin.test>`,
  receivedAt: new Date("2026-12-09T15:00:00Z"),
  fromAddress: "inmail-hit-reply@linkedin.com",
  fromName: "Jordan Reyes",
  subject: `Staff Engineer at Acme ${tag}`,
  text: `Reply\nhttps://www.linkedin.com/messaging/thread/2-${tag}==/\n\nHi Sam,\n\n${body}\n\nBest,\nJordan\n\nThis email was intended for Sam Lee`,
  headers: {},
});

const asked: string[] = [];
const reply: StructuredCall = async (req) => {
  asked.push(req.user);
  const output = req.user.includes("buy our course")
    ? { about_a_job: false, company: null, role: null, sender_title: null, summary: "An ad.", reply: "" }
    : req.user.includes("job_posting")
      ? { target: "Engineering Manager, Checkout", reason: "The posting says the role is on the Checkout team.", note: `${"I built checkout flows end to end. ".repeat(12)}Open to a chat?`, email: "Subject: Staff role\n\nHi, ..." }
      : { about_a_job: true, company: `Acme ${tag}`, role: "Staff Engineer", sender_title: "Talent Partner at Acme", summary: "Onsite Atlanta, Series F.", reply: "Hi Jordan, thanks for reaching out..." };
  return { output, model: "claude-sonnet-5-5", usage: { input_tokens: 100, output_tokens: 50 } } as never;
};
const deps = () => ({ db, catalog: db, userId, call: reply });

beforeAll(async () => {
  ({ id: userId, cleanup: cleanupUser } = await testUser(db));
});

afterAll(async () => {
  await db.from("outreach").delete().eq("user_id", userId).like("subject", `%${tag}%`);
  await db.from("outreach").delete().in("application_id", appIds);
  await db.from("applications").delete().in("id", appIds);
  await db.from("jobs").delete().in("id", jobIds);
  await db.from("notifications").delete().eq("user_id", userId).or(`dedupe_key.like.inmail:<${tag}%,title.like.%${tag}%`);
  await db.from("companies").delete().like("name", `%${tag}%`);
  await cleanupUser();
});

describe("recruiters' LinkedIn messages", () => {
  it("saves a message once with Claude's reply, and follows its posting's board", async () => {
    const mail = inmail("m1", `We're hiring a Staff Engineer. The job spec: [https://job-boards.greenhouse.io/acme${tag}/jobs/77${tag.replace(/\D/g, "").slice(0, 4) || "1"}].`);
    expect(await saveRecruiterMessage(deps(), mail)).toBe("saved");
    expect(await saveRecruiterMessage(deps(), mail)).toBe("seen");
    const { data: rows } = await db.from("outreach").select("*").eq("user_id", userId).eq("message_id", mail.messageId);
    expect(rows).toHaveLength(1);
    expect(rows![0]).toMatchObject({
      kind: "recruiter_message", person_name: "Jordan Reyes", person_title: "Talent Partner at Acme", company: `Acme ${tag}`,
      link_url: `https://www.linkedin.com/messaging/thread/2-${tag}==/`, draft: "Hi Jordan, thanks for reaching out...", status: "new", job_id: null,
    });
    expect(rows![0].message).toContain("We're hiring a Staff Engineer.");
    const { data: company } = await db.from("companies").select("id, ats, board_token").eq("board_token", `acme${tag}`).single();
    expect(company).toMatchObject({ ats: "greenhouse" });
    const { data: follow } = await db.from("user_companies").select("company_id").eq("user_id", userId).eq("company_id", company!.id);
    expect(follow).toHaveLength(1);
    const { data: note } = await db.from("notifications").select("kind, href").eq("user_id", userId).eq("dedupe_key", `inmail:${mail.messageId}`).single();
    expect(note).toEqual({ kind: "recruiter_message", href: "/app/todo?tab=recruiters" });
  });

  it("links the job once Jobrx finds it, and prepares it when you ask", async () => {
    const [m] = (await listRecruiterMessages(db, userId)).filter((x) => x.company === `Acme ${tag}`);
    expect(m.job).toBeNull();
    expect(messageWaiting(m)).toBe(true);
    await expect(setRecruiterMessage(db, userId, m.id, "want")).rejects.toThrow(/hasn't found its posting/);

    const { data: company } = await db.from("companies").select("id").eq("board_token", `acme${tag}`).single();
    const posting = new globalThis.URL(m.posting_url!).pathname.split("/").pop()!;
    const { data: job } = await db
      .from("jobs")
      .insert({ company_id: company!.id, company_name: `Acme ${tag}`, source: "greenhouse", external_id: posting, url: m.posting_url!, title: "Staff Engineer", dedup_key: `${tag}-outreach` })
      .select("id")
      .single();
    jobIds.push(job!.id);
    const [linked] = (await listRecruiterMessages(db, userId)).filter((x) => x.id === m.id);
    expect(linked.job).toMatchObject({ id: job!.id, title: "Staff Engineer", score: null, application: null });

    await setRecruiterMessage(db, userId, m.id, "want");
    expect(await wantedMessageJobIds(db, userId)).toContain(job!.id);
    await setRecruiterMessage(db, userId, m.id, "replied");
    const [replied] = (await listRecruiterMessages(db, userId)).filter((x) => x.id === m.id);
    expect(replied).toMatchObject({ status: "replied", wanted: true });
    expect(messageWaiting(replied)).toBe(false);
  });

  it("skips a message that isn't about a job, and leaves one Claude couldn't read for next run", async () => {
    expect(await saveRecruiterMessage(deps(), inmail("ad", "Want to buy our course?"))).toBe("not_a_job");
    const failing: StructuredCall = async () => ({ output: null, error: "overloaded", model: "claude-sonnet-5-5", usage: { input_tokens: 0, output_tokens: 0 } }) as never;
    expect(await saveRecruiterMessage({ ...deps(), call: failing }, inmail("m2", "A role for you."))).toBe("failed");
    const { data } = await db.from("outreach").select("id").eq("user_id", userId).in("message_id", [`<${tag}-ad@linkedin.test>`, `<${tag}-m2@linkedin.test>`]);
    expect(data).toEqual([]);
  });
});

describe("reaching the hiring manager", () => {
  let appId = "";
  const addApp = async (key: string, status: string) => {
    const { data: job } = await db
      .from("jobs")
      .insert({ company_name: `Truemed ${tag}`, source: "greenhouse", external_id: `${key}${tag}`, url: `https://example.test/${key}`, title: `Staff Full Stack Engineer ${tag}`, dedup_key: `${tag}-${key}`, description_md: "Join the Checkout team. Reports to the Head of Engineering." })
      .select("id")
      .single();
    jobIds.push(job!.id);
    const { data: app } = await db.from("applications").insert({ user_id: userId, job_id: job!.id, status, ...(status === "submitted" ? { submitted_at: new Date().toISOString() } : {}) }).select("id").single();
    appIds.push(app!.id);
    return app!.id as string;
  };
  beforeAll(async () => {
    appId = await addApp("hm", "submitted");
  });

  it("isn't drafted before the application is sent", async () => {
    await expect(draftHiringManager({ db, userId, call: reply }, await addApp("queued", "queued"))).rejects.toThrow(/once the application is sent/);
  });

  it("drafts who to reach and a note within LinkedIn's limit, and reminds you once to follow up", async () => {
    const row = await draftHiringManager({ db, userId, call: reply }, appId);
    expect(row).toMatchObject({ kind: "hiring_manager", target: "Engineering Manager, Checkout", company: `Truemed ${tag}`, status: "new" });
    expect(row.draft!.length).toBeLessThanOrEqual(300);
    expect(asked.at(-1)).toContain("Reports to the Head of Engineering.");

    await expect(updateHiringManager(db, userId, appId, { action: "person", name: "Dana Lee", url: "https://example.com/dana" })).rejects.toThrow(/LinkedIn profile/);
    await updateHiringManager(db, userId, appId, { action: "person", name: "Dana Lee", url: "https://www.linkedin.com/in/dana-lee" });
    const sentAt = new Date("2026-12-10T12:00:00Z");
    await updateHiringManager(db, userId, appId, { action: "sent" }, sentAt);
    expect(await getHiringManager(db, userId, appId)).toMatchObject({ person_name: "Dana Lee", status: "sent", follow_up_at: "2026-12-15T12:00:00+00:00" });

    expect(await remindFollowUps(db, userId, new Date("2026-12-14T12:00:00Z"))).toBe(0);
    expect(await remindFollowUps(db, userId, new Date("2026-12-15T13:00:00Z"))).toBe(1);
    expect(await remindFollowUps(db, userId, new Date("2026-12-16T13:00:00Z"))).toBe(0);
    const { data: note } = await db.from("notifications").select("kind, title, href").eq("user_id", userId).eq("application_id", appId).eq("kind", "follow_up").single();
    expect(note).toEqual({ kind: "follow_up", title: `Follow up with Dana Lee at Truemed ${tag}`, href: `/app/applications/${appId}` });
    await db.from("notifications").delete().eq("application_id", appId);

    await updateHiringManager(db, userId, appId, { action: "answered" });
    expect(await getHiringManager(db, userId, appId)).toMatchObject({ status: "answered", follow_up_at: null });
  });
});
