// Removing jobs nobody applied to, against a local Supabase with a fake look at LinkedIn:
//   - a dry run counts and names what would go and changes nothing
//   - a LinkedIn posting that stopped taking applications goes; one still open stays and is marked looked at
//   - LinkedIn jobs first seen over a month ago go; board jobs closed over a week ago go
//   - a job someone applied to always stays, whatever its age or state
//   - looks that tell nothing (LinkedIn blocking) stop the looking for the run
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { createClient } from "@supabase/supabase-js";
import type { Db } from "@/server/db/types";
import type { PostingState } from "@/server/modules/apply/posting-closed";
import { cleanUpJobs } from "@/server/modules/jobs/job-cleanup";
import type {} from "./setup";
import { testUser } from "./users";

const { url: URL, serviceRoleKey: SERVICE } = inject("supabase");
const db = createClient(URL, SERVICE, { auth: { persistSession: false } }) as unknown as Db;

const tag = randomUUID().slice(0, 8);
const now = new Date();
const daysAgo = (d: number) => new Date(now.getTime() - d * 86_400_000).toISOString();
let userId = "";
let cleanupUser = async () => {};
let companyId = "";
const ids: Record<string, string> = {};

/** The fake LinkedIn: each posting's state by its job id. */
const postings: Record<string, PostingState> = {};
const looked: string[] = [];
const check = async (externalId: string) => {
  looked.push(externalId);
  return postings[externalId] ?? "unknown";
};
const run = (opts: { dryRun?: boolean; checksPerRun?: number } = {}) =>
  cleanUpJobs({ db, now: () => now, check, sleep: async () => {}, onlyCompanyIds: [companyId], ...opts });

async function addJob(key: string, opts: { source?: string; firstSeen?: number; closed?: number; lastSeen?: number; applied?: boolean }) {
  const external = `${Date.now() % 1e9}${Object.keys(ids).length}${tag.replace(/\D/g, "").slice(0, 3)}`;
  const { data, error } = await db
    .from("jobs")
    .insert({
      company_id: companyId,
      company_name: `Cleanco ${tag}`,
      source: opts.source ?? "linkedin",
      external_id: external,
      url: `https://example.test/${tag}/${key}`,
      title: `${key} ${tag}`,
      dedup_key: `${tag}-${key}`,
      first_seen_at: daysAgo(opts.firstSeen ?? 1),
      last_seen_at: daysAgo(opts.lastSeen ?? opts.firstSeen ?? 1),
      closed_at: opts.closed === undefined ? null : daysAgo(opts.closed),
    })
    .select("id, external_id")
    .single();
  if (error) throw new Error(error.message);
  ids[key] = data!.id;
  if (opts.applied) await db.from("applications").insert({ user_id: userId, job_id: data!.id, status: "submitted", submitted_at: daysAgo(1) });
  return data!.external_id as string;
}

const left = async () => {
  const { data } = await db.from("jobs").select("id").in("id", Object.values(ids));
  const present = new Set(data!.map((j) => j.id));
  return Object.keys(ids).filter((k) => present.has(ids[k])).sort();
};

beforeAll(async () => {
  ({ id: userId, cleanup: cleanupUser } = await testUser(db));
  const { data } = await db.from("companies").insert({ name: `Cleanco ${tag}`, ats: "greenhouse", board_token: `clean${tag}` }).select("id").single();
  companyId = data!.id;
  postings[await addJob("li-gone", { lastSeen: 3 })] = "closed";
  postings[await addJob("li-open", { lastSeen: 2 })] = "open";
  postings[await addJob("li-gone-applied", { lastSeen: 4, applied: true })] = "closed";
  await addJob("li-old", { firstSeen: 40 });
  await addJob("li-old-applied", { firstSeen: 40, applied: true });
  await addJob("board-closed-long", { source: "greenhouse", closed: 8 });
  await addJob("board-closed-recent", { source: "greenhouse", closed: 2 });
  await addJob("board-closed-applied", { source: "greenhouse", closed: 8, applied: true });
  await addJob("board-open", { source: "greenhouse" });
});

afterAll(async () => {
  await db.from("applications").delete().in("job_id", Object.values(ids));
  await db.from("jobs").delete().in("id", Object.values(ids));
  await db.from("companies").delete().eq("id", companyId);
  await cleanupUser();
});

describe("cleaning up jobs nobody applied to", () => {
  it("in a dry run, counts and names what would go and changes nothing", async () => {
    const res = await run({ dryRun: true });
    expect(res).toMatchObject({ checked: 2, gone: 1, old: 1, closed: 1 });
    expect(res.examples).toEqual({ gone: [`li-gone ${tag} at Cleanco ${tag}`], old: [`li-old ${tag} at Cleanco ${tag}`], closed: [`board-closed-long ${tag} at Cleanco ${tag}`] });
    expect(await left()).toHaveLength(Object.keys(ids).length);
    const { data } = await db.from("jobs").select("last_seen_at").eq("id", ids["li-open"]).single();
    expect(new Date(data!.last_seen_at).getTime()).toBeLessThan(now.getTime() - 86_400_000);
  });

  it("removes the gone, the old and the long closed, keeping everything applied to", async () => {
    looked.length = 0;
    const res = await run();
    expect(res).toMatchObject({ checked: 2, gone: 1, old: 1, closed: 1 });
    expect(await left()).toEqual(["board-closed-applied", "board-closed-recent", "board-open", "li-gone-applied", "li-old-applied", "li-open"].sort());
    // The one still open is marked looked at, so the next run looks at others first.
    const { data } = await db.from("jobs").select("last_seen_at").eq("id", ids["li-open"]).single();
    expect(data!.last_seen_at).toBe(now.toISOString().replace("Z", "+00:00"));
  });

  it("stops looking for the run when LinkedIn tells nothing several times in a row", async () => {
    for (let i = 0; i < 7; i++) await addJob(`li-blocked-${i}`, { lastSeen: 10 + i });
    looked.length = 0;
    const res = await run({ checksPerRun: 20 });
    expect(res.checked).toBe(5);
    expect(res.gone).toBe(0);
    expect(await left()).toEqual(expect.arrayContaining(["li-blocked-0", "li-blocked-6", "li-open"]));
  });
});
