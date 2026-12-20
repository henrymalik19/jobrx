// Follow-ups, against a local Supabase:
//   - the lane: applications that heard nothing for a while, with who to reach and what to send them
//   - Fill in on LinkedIn: a note to someone not connected, a second message to someone you messaged
//   - sending it (by the runner or yourself) records the follow-up; Skip passes over the application
//   - people found late get your follow-up wording, and follow-ups stay off the outreach list
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { createClient } from "@supabase/supabase-js";
import type { Db } from "@/server/db/types";
import type { StructuredCall } from "@/server/integrations/anthropic/claude";
import { fillFollowUp, listFollowUps, markFollowUp } from "@/server/modules/outreach/follow-ups";
import { contactOutcome, listContactsToSend, NOTE_MAX, OUTREACH_SETTING, saveOutreachSettings, savePeople } from "@/server/modules/outreach/linkedin-outreach";
import type {} from "./setup";
import { testUser } from "./users";

const { url: URL, serviceRoleKey: SERVICE } = inject("supabase");
const db = createClient(URL, SERVICE, { auth: { persistSession: false } }) as unknown as Db;

const tag = randomUUID().slice(0, 8);
let userId = "";
let cleanupUser = async () => {};
const jobIds: string[] = [];
const appIds: string[] = [];
const now = new Date();
const ago = (days: number) => new Date(now.getTime() - days * 86_400_000).toISOString();

async function sentApp(key: string, daysAgo: number, extra: { closed?: boolean; followUp?: "sent" } = {}): Promise<string> {
  const { data: job } = await db
    .from("jobs")
    .insert({
      company_name: `Followco ${tag}`, source: "greenhouse", external_id: `${key}${tag}`, url: `https://example.test/${tag}/${key}`, title: `Engineer ${key}`,
      dedup_key: `${tag}-fu-${key}`, closed_at: extra.closed ? ago(1) : null, description_md: "Platform team.",
    })
    .select("id")
    .single();
  jobIds.push(job!.id);
  const { data: app } = await db
    .from("applications")
    .insert({ user_id: userId, job_id: job!.id, status: "submitted", submitted_at: ago(daysAgo), follow_up: extra.followUp ?? null } as never)
    .select("id")
    .single();
  appIds.push(app!.id);
  return app!.id;
}

async function contact(applicationId: string, key: string, status: string, extra: Record<string, unknown> = {}): Promise<string> {
  const { data, error } = await db
    .from("outreach")
    .insert({
      user_id: userId, kind: "linkedin_contact", application_id: applicationId, contact_role: "hiring_manager", company: `Followco ${tag}`, person_name: `Dana ${key}`,
      person_key: `dana-${key}-${tag}`, link_url: `https://www.linkedin.com/in/dana-${key}-${tag}/`, draft: "Hi Dana, I just applied.", message_draft: "Thanks for connecting.", status, ...extra,
    } as never)
    .select("id")
    .single();
  if (error) throw new Error(error.message);
  return data!.id;
}

const appRow = async (id: string) => (await db.from("applications").select("follow_up, follow_up_at").eq("id", id).single()).data!;
const contactRow = async (id: string) => (await db.from("outreach").select("status, draft, message_draft, follow_up, runner_step, messaged_at").eq("id", id).single()).data!;

let apps: Record<string, string> = {};
let people: Record<string, string> = {};

beforeAll(async () => {
  ({ id: userId, cleanup: cleanupUser } = await testUser(db));
  await saveOutreachSettings(db, userId, {
    hiring_manager: true, recruiter: false, note: "Hi {first_name}", message: "Thanks {first_name}",
    follow_up_note: "Hi {first_name}, I applied for {role} {days} days ago. – {my_name}", follow_up_message: "Hi {first_name}, following up on {role}.", follow_up_days: 7,
  });
  apps = {
    notConnected: await sentApp("note", 9),
    messaged: await sentApp("msg", 12),
    nobody: await sentApp("nobody", 15),
    tooNew: await sentApp("new", 3),
    tooOld: await sentApp("old", 30),
    closed: await sentApp("closed", 10, { closed: true }),
    done: await sentApp("done", 10, { followUp: "sent" }),
  };
  people = {
    notConnected: await contact(apps.notConnected, "a", "new"),
    messaged: await contact(apps.messaged, "b", "messaged", { accepted_at: ago(8), messaged_at: ago(6) }),
  };
});

afterAll(async () => {
  await db.from("outreach").delete().in("application_id", appIds);
  await db.from("applications").delete().in("id", appIds);
  await db.from("jobs").delete().in("id", jobIds);
  await db.from("notifications").delete().eq("user_id", userId).eq("kind", "linkedin_outreach");
  await db.from("user_settings").delete().eq("user_id", userId).eq("key", OUTREACH_SETTING);
  await cleanupUser();
});

describe("follow-ups", () => {
  it("lists quiet applications in the window, with who to reach and what to send", async () => {
    const lane = await listFollowUps(db, userId, now);
    const mine = new Map(lane.items.filter((f) => appIds.includes(f.applicationId)).map((f) => [f.applicationId, f]));
    expect([...mine.keys()].sort()).toEqual([apps.notConnected, apps.messaged, apps.nobody].sort());
    expect(mine.get(apps.notConnected)).toMatchObject({ kind: "note", days: 9, text: expect.stringMatching(/^Hi Dana, I applied for Engineer note 9 days ago\./) });
    expect(mine.get(apps.messaged)).toMatchObject({ kind: "message", text: "Hi Dana, following up on Engineer msg." });
    expect(mine.get(apps.nobody)).toMatchObject({ kind: null, contact: null, searched: false });
    expect(lane.tooOld).toBeGreaterThanOrEqual(1);
    expect(lane.closed).toBeGreaterThanOrEqual(1);
    expect(lane.outreachOn).toBe(true);
  });

  it("fills in a second message, and its sending records the follow-up", async () => {
    await fillFollowUp(db, userId, people.messaged, "Hi Dana, just checking in on the Engineer role.", now);
    expect(await contactRow(people.messaged)).toMatchObject({ status: "accepted", message_draft: "Hi Dana, just checking in on the Engineer role.", follow_up: true, runner_step: "fill" });
    await contactOutcome(db, userId, people.messaged, { kind: "sent", withNote: false }, now);
    expect(await contactRow(people.messaged)).toMatchObject({ status: "messaged", runner_step: null });
    expect((await appRow(apps.messaged)).follow_up).toBe("sent");
    // Once followed up, it leaves the lane.
    expect((await listFollowUps(db, userId, now)).items.some((f) => f.applicationId === apps.messaged)).toBe(false);
  });

  it("keeps a note within LinkedIn's limit, and I sent it records the request and the follow-up", async () => {
    await expect(fillFollowUp(db, userId, people.notConnected, "x".repeat(NOTE_MAX + 1), now)).rejects.toThrow(/characters in a note/);
    await markFollowUp(db, userId, apps.notConnected, "sent", people.notConnected, now);
    expect(await contactRow(people.notConnected)).toMatchObject({ status: "requested", follow_up: true });
    expect((await appRow(apps.notConnected)).follow_up).toBe("sent");
  });

  it("skips an application, and keeps follow-ups off the outreach list", async () => {
    await markFollowUp(db, userId, apps.nobody, "skipped", undefined, now);
    expect((await appRow(apps.nobody)).follow_up).toBe("skipped");
    const late = await contact(apps.tooNew, "c", "new", { follow_up: true });
    expect((await listContactsToSend(db, userId)).some((c) => c.id === late)).toBe(false);
  });

  it("writes your follow-up for people found once an application is quiet", async () => {
    const quiet = await sentApp("late", 10);
    const call: StructuredCall = async () =>
      ({
        output: {
          hiring_manager: { index: 0, confidence: 0.9, name: "Riley Moss", title: "Engineering Manager", reason: "Leads the team." },
          recruiter: { index: null, confidence: 0, name: "", title: "", reason: "" },
        },
        model: "claude-haiku-5-5",
        usage: { input_tokens: 10, output_tokens: 5 },
      }) as never;
    const [saved] = await savePeople({ db, userId, call, now: () => now }, quiet, [
      { role: "hiring_manager", url: `https://www.linkedin.com/in/riley-moss-${tag}/`, text: "Riley Moss\nEngineering Manager" },
    ]);
    expect(saved).toMatchObject({ follow_up: true, draft: expect.stringMatching(/^Hi Riley, I applied for Engineer late 10 days ago\./), message_draft: "Hi Riley, following up on Engineer late." });
  });
});
