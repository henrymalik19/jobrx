// LinkedIn outreach after you apply, against a local Supabase with a fake Claude:
//   - nothing is looked up until you turn it on; then each recently sent application once
//   - from the search results, Claude's picks are saved with your note and message filled in (a note within
//     LinkedIn's limit); an unsure pick, a repeat and anyone you've reached before are left out; you're told
//   - Fill in, the runner's claim, waiting for Send, Send, sent: a note counted against the month's five, and
//     none once LinkedIn says they've run out
//   - accepted (from your connections) readies the message, which is sent the same way; skip and edits
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { createClient } from "@supabase/supabase-js";
import type { Db } from "@/server/db/types";
import type { StructuredCall } from "@/server/integrations/anthropic/claude";
import {
  actOnContact,
  claimContact,
  contactOutcome,
  listApplicationContacts,
  listContactsToSend,
  markAccepted,
  nextPeopleSearch,
  notesRunOut,
  notesThisMonth,
  NOTES_OUT_SETTING,
  NOTE_MAX,
  OUTREACH_SETTING,
  saveOutreachSettings,
  savePeople,
} from "@/server/modules/outreach/linkedin-outreach";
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

async function sentApp(key: string, opts: { daysAgo?: number; title?: string } = {}): Promise<string> {
  const { data: job } = await db
    .from("jobs")
    .insert({ company_name: `Acme ${tag}`, source: "greenhouse", external_id: `${key}${tag}`, url: `https://example.test/${tag}/${key}`, title: opts.title ?? "Senior Backend Engineer", dedup_key: `${tag}-${key}`, description_md: "Join the Platform team." })
    .select("id")
    .single();
  jobIds.push(job!.id);
  const submitted = new Date(now.getTime() - (opts.daysAgo ?? 0) * 86_400_000).toISOString();
  const { data: app } = await db.from("applications").insert({ user_id: userId, job_id: job!.id, status: "submitted", submitted_at: submitted }).select("id").single();
  appIds.push(app!.id);
  return app!.id as string;
}

/** A fake Claude: picks the recruiter's and the manager's cards from the results it's shown, sure of both. */
const picks = { recruiter: { confidence: 0.9 }, hiring_manager: { confidence: 0.8 } };
const call: StructuredCall = async (req) => {
  const cards = [...req.user.matchAll(/^\[(\d+)\] [^\n]*\n([^\n]*)/gm)].map(([, i, first]) => ({ index: Number(i), first }));
  const find = (who: string) => cards.find((c) => c.first.startsWith(who))?.index ?? null;
  return {
    output: {
      recruiter: { ...picks.recruiter, index: find("Jordan"), name: "Jordan Park", title: "Technical Recruiter at Acme", reason: "Hires engineers at Acme." },
      hiring_manager: { ...picks.hiring_manager, index: find("Dana"), name: "Dana Lee", title: "Engineering Manager, Platform", reason: "Leads the Platform team." },
    },
    model: "claude-haiku-5-5",
    usage: { input_tokens: 100, output_tokens: 50 },
  } as never;
};

const people = (suffix: string) => [
  { role: "recruiter" as const, url: `https://www.linkedin.com/in/jordan-park-${suffix}/?miniProfileUrn=1`, text: "Jordan Park\n• 2nd\nTechnical Recruiter | Acme" },
  { role: "recruiter" as const, url: `https://www.linkedin.com/in/jordan-park-${suffix}/`, text: "Jordan Park (again)" },
  { role: "hiring_manager" as const, url: `https://www.linkedin.com/in/Dana-Lee-${suffix}/`, text: "Dana Lee\n• 2nd\nEngineering Manager, Platform @ Acme" },
];

beforeAll(async () => {
  ({ id: userId, cleanup: cleanupUser } = await testUser(db));
});

afterAll(async () => {
  await db.from("outreach").delete().in("application_id", appIds);
  await db.from("applications").delete().in("id", appIds);
  await db.from("jobs").delete().in("id", jobIds);
  await db.from("notifications").delete().eq("user_id", userId).eq("kind", "linkedin_outreach");
  await db.from("user_settings").delete().eq("user_id", userId).in("key", [OUTREACH_SETTING, NOTES_OUT_SETTING]);
  await cleanupUser();
});

describe("finding people after you apply", () => {
  let appId = "";
  beforeAll(async () => {
    appId = await sentApp("one");
    await sentApp("old", { daysAgo: 30 });
  });

  it("looks nothing up until you turn it on, then the recent sent application, searching for both", async () => {
    expect(await nextPeopleSearch(db, userId, now)).toBeNull();
    await saveOutreachSettings(db, userId, { hiring_manager: true, recruiter: true, note: "Hi {first_name}, I applied for {role} at {company}. – {my_name}", message: "Thanks for connecting, {first_name}. I applied at {company}." });
    const next = await nextPeopleSearch(db, userId, now);
    expect(next).toMatchObject({ applicationId: appId, company: `Acme ${tag}` });
    expect(next!.searches).toEqual([
      { role: "hiring_manager", keywords: `Acme ${tag} engineering manager` },
      { role: "recruiter", keywords: `Acme ${tag} recruiter` },
    ]);
  });

  it("saves Claude's picks with your note and message filled in, once, and tells you", async () => {
    const saved = await savePeople({ db, userId, call, now: () => now }, appId, people("a"));
    expect(saved).toHaveLength(2);
    const contacts = await listApplicationContacts(db, userId, appId);
    const dana = contacts.find((c) => c.contact_role === "hiring_manager")!;
    expect(dana).toMatchObject({ person_name: "Dana Lee", person_title: "Engineering Manager, Platform", link_url: "https://www.linkedin.com/in/dana-lee-a/", status: "new" });
    expect(dana.draft).toBe(`Hi Dana, I applied for Senior Backend Engineer at Acme ${tag}. – ${(await db.from("profiles").select("first_name").eq("user_id", userId).single()).data?.first_name ?? ""}`.trim());
    expect(dana.draft!.length).toBeLessThanOrEqual(NOTE_MAX);
    expect(dana.message_draft).toBe(`Thanks for connecting, Dana. I applied at Acme ${tag}.`);
    const { data: app } = await db.from("applications").select("linkedin_searched_at").eq("id", appId).single();
    expect(app!.linkedin_searched_at).not.toBeNull();
    const { data: told } = await db.from("notifications").select("title").eq("user_id", userId).eq("kind", "linkedin_outreach");
    expect(told!.map((n) => n.title)).toContain(`2 people to reach at Acme ${tag}`);
    // Looked up once: the next search is for another application (none here).
    expect(await savePeople({ db, userId, call, now: () => now }, appId, people("b"))).toEqual([]);
    expect(await nextPeopleSearch(db, userId, now)).toBeNull();
  });

  it("leaves out an unsure pick and anyone you've reached before", async () => {
    const other = await sentApp("two");
    picks.hiring_manager.confidence = 0.3;
    try {
      // Jordan (reached about the first application) again, and a new manager Claude isn't sure of: nobody.
      const results = [people("a")[0], people("d")[2]];
      const saved = await savePeople({ db, userId, call, now: () => now }, other, results);
      expect(saved).toEqual([]);
    } finally {
      picks.hiring_manager.confidence = 0.8;
    }
  });
});

describe("filling in and sending", () => {
  let dana = "";
  let jordan = "";
  beforeAll(async () => {
    const appId = await sentApp("three");
    await savePeople({ db, userId, call, now: () => now }, appId, people("c"));
    const contacts = await listApplicationContacts(db, userId, appId);
    dana = contacts.find((c) => c.contact_role === "hiring_manager")!.id;
    jordan = contacts.find((c) => c.contact_role === "recruiter")!.id;
  });

  it("asks the runner to fill in a request with your note, waits for Send, and counts the note once sent", async () => {
    const before = await notesThisMonth(db, userId, now);
    await expect(actOnContact(db, userId, dana, { action: "send" }, now)).rejects.toThrow(/isn't filled in yet/);
    await actOnContact(db, userId, dana, { action: "fill" }, now);
    await expect(actOnContact(db, userId, dana, { action: "fill" }, now)).rejects.toThrow(/already on it/);
    // One runner gets it.
    expect(await claimContact(db, dana, now)).toBe(true);
    expect(await claimContact(db, dana, now)).toBe(false);
    await contactOutcome(db, userId, dana, { kind: "waiting" }, now);
    expect((await listContactsToSend(db, userId)).find((c) => c.id === dana)).toMatchObject({ runner_step: "waiting_for_you", with_note: true });
    await actOnContact(db, userId, dana, { action: "send" }, now);
    await contactOutcome(db, userId, dana, { kind: "sent", withNote: true }, now);
    const [row] = (await listApplicationContacts(db, userId, (await db.from("outreach").select("application_id").eq("id", dana).single()).data!.application_id!)).filter((c) => c.id === dana);
    expect(row).toMatchObject({ status: "requested", runner_step: null, with_note: true });
    expect(row.sent_at).not.toBeNull();
    expect((await notesThisMonth(db, userId, now)).used).toBe(before.used + 1);
  });

  it("sends requests without a note once LinkedIn says they've run out", async () => {
    await notesRunOut(db, userId, now);
    expect((await notesThisMonth(db, userId, now)).left).toBe(0);
    await actOnContact(db, userId, jordan, { action: "fill" }, now);
    const { data } = await db.from("outreach").select("with_note, runner_step").eq("id", jordan).single();
    expect(data).toEqual({ with_note: false, runner_step: "fill" });
    // Cancelled from the app: the runner lets it go.
    await actOnContact(db, userId, jordan, { action: "cancel" }, now);
    expect((await db.from("outreach").select("runner_step").eq("id", jordan).single()).data!.runner_step).toBeNull();
  });

  it("readies the message once they accept, and sends it the same way", async () => {
    expect(await markAccepted(db, userId, ["https://www.linkedin.com/in/DANA-LEE-C/?x=1", "https://www.linkedin.com/in/someone-else/"], now)).toBe(1);
    expect(await markAccepted(db, userId, ["https://www.linkedin.com/in/dana-lee-c/"], now)).toBe(0);
    const { data: told } = await db.from("notifications").select("title").eq("user_id", userId).eq("kind", "linkedin_outreach").like("title", "%accepted%");
    expect(told).toHaveLength(1);
    await actOnContact(db, userId, dana, { action: "edit", message: "Thanks, Dana. Glad to connect." }, now);
    await actOnContact(db, userId, dana, { action: "fill" }, now);
    expect(await claimContact(db, dana, now)).toBe(true);
    await contactOutcome(db, userId, dana, { kind: "waiting" }, now);
    await contactOutcome(db, userId, dana, { kind: "sent", withNote: false }, now);
    const { data } = await db.from("outreach").select("status, message_draft, messaged_at, with_note").eq("id", dana).single();
    expect(data).toMatchObject({ status: "messaged", message_draft: "Thanks, Dana. Glad to connect.", with_note: true });
    expect(data!.messaged_at).not.toBeNull();
    // Nothing left to send to her.
    expect((await listContactsToSend(db, userId)).some((c) => c.id === dana)).toBe(false);
  });

  it("skips, keeps notes within LinkedIn's limit, and puts back what the runner couldn't do", async () => {
    await expect(actOnContact(db, userId, jordan, { action: "edit", note: "x".repeat(NOTE_MAX + 1) }, now)).rejects.toThrow(/characters/);
    await contactOutcome(db, userId, jordan, { kind: "back", note: "Their profile had no Connect button." }, now);
    expect((await db.from("outreach").select("runner_note").eq("id", jordan).single()).data!.runner_note).toMatch(/no Connect/);
    await actOnContact(db, userId, jordan, { action: "skip" }, now);
    expect((await listContactsToSend(db, userId)).some((c) => c.id === jordan)).toBe(false);
  });
});
