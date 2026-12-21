// Recruiters to meet, against a local Supabase:
//   - each week's companies: ones you always include, then the most open roles that match you; never twice
//   - the runner's search for one, sharing the day's searches; the recruiter Claude picks is saved with your hello
//   - staffing agencies left out when you've turned them off
//   - connecting (plain requests), skipping, and saying hello once they accept
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { createClient } from "@supabase/supabase-js";
import type { Db } from "@/server/db/types";
import type { StructuredCall } from "@/server/integrations/anthropic/claude";
import { listContactsToSend, markAccepted, OUTREACH_SETTING, saveOutreachSettings } from "@/server/modules/outreach/linkedin-outreach";
import { connectRecruiters, helloRecruiter, listRecruiters, mondayOf, nextRecruiterSearch, pickWeek, saveRecruiter, skipRecruiters } from "@/server/modules/outreach/recruiters";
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
const co = (name: string) => `${name} ${tag}`;

async function app(company: string, status: string, score: number, opts: { closed?: boolean; title?: string } = {}): Promise<void> {
  const key = randomUUID().slice(0, 8);
  const { data: job, error } = await db
    .from("jobs")
    .insert({ company_name: company, source: "greenhouse", external_id: `${key}${tag}`, url: `https://example.test/${tag}/${key}`, title: opts.title ?? `Engineer ${key}`, dedup_key: `${tag}-rec-${key}`, closed_at: opts.closed ? now.toISOString() : null })
    .select("id")
    .single();
  if (error) throw new Error(error.message);
  jobIds.push(job!.id);
  const { data: match } = await db.from("matches").insert({ user_id: userId, job_id: job!.id, hard_filter_passed: true, score, status: "scored" } as never).select("id").single();
  const { data: a } = await db.from("applications").insert({ user_id: userId, job_id: job!.id, status, match_id: match?.id ?? null, submitted_at: status === "submitted" ? now.toISOString() : null }).select("id").single();
  appIds.push(a!.id);
}

const settings = (over: Record<string, unknown> = {}) =>
  saveOutreachSettings(db, userId, { hiring_manager: false, recruiter: false, recruiters: true, recruiters_per_week: 30, recruiters_always: [co("Zeta")], recruiters_never: [co("Nope")], ...over });

/** A fake Claude: picks the first result, sure of it, and says whether the company is an agency. */
const picker = (agency: boolean): StructuredCall => async () =>
  ({
    output: { index: 0, confidence: 0.9, name: "Priya Nair", title: `Technical Recruiter at ${tag}`, reason: "Hires engineers.", agency },
    model: "claude-haiku-5-5",
    usage: { input_tokens: 10, output_tokens: 5 },
  }) as never;
const card = (who: string) => [{ role: "recruiter" as const, url: `https://www.linkedin.com/in/${who}-${tag}/`, text: `${who}\nTechnical Recruiter` }];

beforeAll(async () => {
  ({ id: userId, cleanup: cleanupUser } = await testUser(db));
  await db.from("recruiter_targets").delete().eq("user_id", userId);
  await settings();
  // Acme: 3 open roles; Bolt: 1 open (and you applied to one); Gone: only closed; Nope: never; Reached: someone reached there.
  await app(co("Acme"), "queued", 84, { title: "Senior Backend Engineer" });
  await app(co("Acme"), "manual", 80);
  await app(co("Acme"), "needs_input", 70);
  await app(co("Bolt"), "queued", 90);
  await app(co("Bolt"), "submitted", 88);
  await app(co("Gone"), "queued", 95, { closed: true });
  await app(co("Nope"), "queued", 95);
  await app(co("Reached"), "submitted", 80);
  await app(co("Reached"), "queued", 80);
  await db.from("outreach").insert({
    user_id: userId, kind: "linkedin_contact", application_id: appIds[appIds.length - 2], contact_role: "recruiter", company: co("Reached"), person_name: "Sam", person_key: `sam-${tag}`, status: "requested",
  } as never);
});

afterAll(async () => {
  await db.from("outreach").delete().eq("user_id", userId).like("company", `%${tag}%`);
  await db.from("recruiter_targets").delete().eq("user_id", userId);
  await db.from("notifications").delete().eq("user_id", userId).eq("kind", "linkedin_outreach");
  await db.from("applications").delete().in("id", appIds);
  await db.from("matches").delete().in("job_id", jobIds);
  await db.from("jobs").delete().in("id", jobIds);
  await db.from("user_settings").delete().eq("user_id", userId).eq("key", OUTREACH_SETTING);
  await cleanupUser();
});

describe("recruiters to meet", () => {
  it("picks this week's companies once: always-included first, then the most open roles", async () => {
    expect(await pickWeek(db, userId, now)).toBeGreaterThanOrEqual(3);
    expect(await pickWeek(db, userId, now)).toBe(0);
    const { data } = await db.from("recruiter_targets").select("company, roles, best, applied, pinned, week").eq("user_id", userId).like("company", `%${tag}`);
    const mine = new Map((data ?? []).map((t) => [t.company, t]));
    expect([...mine.keys()].sort()).toEqual([co("Acme"), co("Bolt"), co("Zeta")].sort());
    expect(mine.get(co("Zeta"))).toMatchObject({ pinned: true, roles: 0, week: mondayOf(now) });
    expect(mine.get(co("Acme"))).toMatchObject({ roles: 3, best: 84, applied: 0 });
    expect(mine.get(co("Bolt"))).toMatchObject({ roles: 1, best: 90, applied: 1 });
  });

  it("searches the always-included company first, then saves the recruiter Claude picks with your hello", async () => {
    const search = await nextRecruiterSearch(db, userId, now);
    expect(search).toMatchObject({ company: co("Zeta"), searches: [{ role: "recruiter", keywords: `${co("Zeta")} recruiter` }] });
    const { data: acme } = await db.from("recruiter_targets").select("id").eq("user_id", userId).eq("company", co("Acme")).single();
    const saved = await saveRecruiter({ db, userId, call: picker(false), now: () => now }, acme!.id, card("priya"));
    expect(saved).toMatchObject({ target_id: acme!.id, application_id: null, contact_role: "recruiter", agency: false, draft: null, status: "new" });
    expect(saved!.message_draft).toMatch(/^Hi Priya, thanks for connecting! .* I saw Acme \S+ is hiring for Senior Backend Engineer\./);
    // Looked up once.
    expect(await saveRecruiter({ db, userId, call: picker(false), now: () => now }, acme!.id, card("other"))).toBeNull();
    // Not on the application outreach list.
    expect((await listContactsToSend(db, userId)).some((c) => c.id === saved!.id)).toBe(false);
  });

  it("leaves out a staffing agency when you've turned those off", async () => {
    await settings({ recruiters_agencies: false });
    const { data: bolt } = await db.from("recruiter_targets").select("id").eq("user_id", userId).eq("company", co("Bolt")).single();
    expect(await saveRecruiter({ db, userId, call: picker(true), now: () => now }, bolt!.id, card("tom"))).toBeNull();
    const { data } = await db.from("recruiter_targets").select("searched_at, skipped_at").eq("id", bolt!.id).single();
    expect(data!.searched_at).not.toBeNull();
    expect(data!.skipped_at).not.toBeNull();
    await settings();
  });

  it("connects with a plain request, and says hello once they accept", async () => {
    const lane = await listRecruiters(db, userId, now);
    const acme = lane.picks.find((p) => p.company === co("Acme"))!;
    expect(acme.contact?.person_name).toBe("Priya Nair");
    expect(lane.picks.some((p) => p.company === co("Bolt"))).toBe(false);
    expect(await connectRecruiters(db, userId, [acme.contact!.id], now)).toBe(1);
    const { data: asked } = await db.from("outreach").select("runner_step, with_note").eq("id", acme.contact!.id).single();
    expect(asked).toEqual({ runner_step: "fill", with_note: false });

    await db.from("outreach").update({ status: "requested", runner_step: null }).eq("id", acme.contact!.id);
    expect(await markAccepted(db, userId, [`https://www.linkedin.com/in/priya-${tag}/`], now)).toBe(1);
    const after = await listRecruiters(db, userId, now);
    expect(after.accepted.map((c) => c.id)).toContain(acme.contact!.id);
    await helloRecruiter(db, userId, acme.contact!.id, "Hi Priya, great to connect!", now);
    const { data: hello } = await db.from("outreach").select("message_draft, runner_step").eq("id", acme.contact!.id).single();
    expect(hello).toEqual({ message_draft: "Hi Priya, great to connect!", runner_step: "fill" });
  });

  it("skips a company for the week, and its recruiter", async () => {
    const { data: zeta } = await db.from("recruiter_targets").select("id").eq("user_id", userId).eq("company", co("Zeta")).single();
    await saveRecruiter({ db, userId, call: picker(false), now: () => now }, zeta!.id, card("jenna"));
    await skipRecruiters(db, userId, [zeta!.id], now);
    const lane = await listRecruiters(db, userId, now);
    expect(lane.picks.some((p) => p.company === co("Zeta"))).toBe(false);
    const { data } = await db.from("outreach").select("status").eq("target_id", zeta!.id).single();
    expect(data!.status).toBe("skipped");
  });
});
