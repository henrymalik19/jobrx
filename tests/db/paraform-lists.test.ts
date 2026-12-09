// A recruiter's Paraform list imported for a user against a local Supabase, with fake Paraform answers:
//   - the recruiter's roles and the suggested ones your filters keep become jobs under their companies, which you
//     then follow; reading the list again adds nothing
//   - the runner finds a role's application on your list
//   - wanted roles (the recruiter's, and ones you add) are prepared whatever their score, even ruled out by your
//     filters; one you dismiss isn't
//   - To do sees each list with its roles' scores, applications and drafted answers, and the best suggestions
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { createClient } from "@supabase/supabase-js";
import type { Db } from "@/server/db/types";
import type { ParaformList, ParaformRole } from "@/server/integrations/ats/paraform";
import {
  getParaformLists,
  importParaformList,
  listForRole,
  listOutreach,
  PARAFORM_LISTS_KEY,
  setRoleChoice,
  wantedJobIds,
} from "@/server/modules/discovery/paraform-lists";
import { listWantedCandidates } from "@/server/modules/prepare/prepare.repository";
import type {} from "./setup";
import { setUserSettings, testUser } from "./users";

const { url: URL, serviceRoleKey: SERVICE } = inject("supabase");
const db = createClient(URL, SERVICE, { auth: { persistSession: false } }) as unknown as Db;

const tag = randomUUID().slice(0, 8);
const listId = `list${tag}`.padEnd(24, "0");
const role = (id: string, extra: Partial<ParaformList["roles"][number]> = {}): ParaformList["roles"][number] => ({
  id: `${id}${tag}`, title: "Product Engineer", company: `Acme ${tag}`, location: "United States", remoteType: "remote",
  salaryMin: 160000, salaryMax: 190000, recruiterAdded: false, interested: false, ...extra,
});
const list: ParaformList = {
  id: listId,
  recruiter: "Sam Recruiter",
  roles: [
    role("r1", { recruiterAdded: true, title: "Full-Stack Product Engineer", company: `Clearview ${tag}` }),
    role("s1", { title: "Staff Engineer" }),
    role("s2", { title: "Senior Engineer", location: "Austin, TX" }),
    // Your title filter skips it.
    role("s3", { title: "Product Designer" }),
  ],
};
const details = (id: string): ParaformRole => ({
  id, active: true, descriptionHtml: "<p>Build it.</p><ul><li>React</li></ul>",
  questions: [{ fieldName: "resume", label: "Resume", description: null, required: true, fieldType: "file", options: [], group: "application" }],
});
let userId = "";
let cleanupUser = async () => {};
const fetched: string[] = [];
const deps = {
  fetchList: async () => list,
  fetchRole: async (id: string) => {
    fetched.push(id);
    return details(id);
  },
  now: () => new Date("2026-12-09T12:00:00Z"),
};
const jobId = async (roleId: string) => (await db.from("jobs").select("id").eq("source", "paraform").eq("external_id", `${roleId}${tag}`).single()).data!.id as string;

let restoreSettings = async () => {};

beforeAll(async () => {
  ({ id: userId, cleanup: cleanupUser } = await testUser(db));
  // The owner is shared with other tests: these settings go back afterwards.
  restoreSettings = await setUserSettings(db, userId, { discover_filter: { include: [], exclude: ["designer"] }, discover_job_filter: {}, [PARAFORM_LISTS_KEY]: [] });
});

afterAll(async () => {
  const { data: jobs } = await db.from("jobs").select("id").eq("source", "paraform").like("external_id", `%${tag}`);
  const ids = (jobs ?? []).map((j) => j.id);
  await db.from("applications").delete().eq("user_id", userId).in("job_id", ids);
  await db.from("matches").delete().eq("user_id", userId).in("job_id", ids);
  await db.from("jobs").delete().in("id", ids);
  await db.from("companies").delete().like("name", `%${tag}`);
  await restoreSettings();
  await cleanupUser();
});

describe("Paraform lists", () => {
  it("saves the recruiter's roles and the suggestions your filters keep as jobs, under companies you follow, once", async () => {
    const first = await importParaformList(db, userId, listId, { ...deps, subject: "A role that looks close" });
    expect(first).toEqual({ inserted: 3, duplicates: 0, recruiterRoles: 1 });
    expect(fetched.sort()).toEqual([`r1${tag}`, `s1${tag}`, `s2${tag}`]);

    const { data: jobs } = await db.from("jobs").select("external_id, title, url, remote_type, salary_min, description_md, company_id").eq("source", "paraform").like("external_id", `%${tag}`).order("external_id");
    expect(jobs!.map((j) => j.external_id)).toEqual([`r1${tag}`, `s1${tag}`, `s2${tag}`]);
    expect(jobs![0]).toMatchObject({ title: "Full-Stack Product Engineer", url: `https://www.paraform.com/lists/${listId}/role/r1${tag}`, remote_type: "remote", salary_min: 160000 });
    expect(jobs![0].description_md).toBe("Build it.\nReact");
    const { data: follows } = await db.from("user_companies").select("company_id").eq("user_id", userId).in("company_id", jobs!.map((j) => j.company_id!));
    expect(follows).toHaveLength(2);

    const [saved] = await getParaformLists(db, userId);
    expect(saved).toMatchObject({ id: listId, recruiter: "Sam Recruiter", subject: "A role that looks close", recruiter_roles: [`r1${tag}`], suggested: [`s1${tag}`, `s2${tag}`] });

    // Read again (a later check): nothing new, no roles read twice, the email's subject kept.
    fetched.length = 0;
    expect(await importParaformList(db, userId, listId, deps)).toEqual({ inserted: 0, duplicates: 0, recruiterRoles: 1 });
    expect(fetched).toEqual([]);
    expect((await getParaformLists(db, userId))[0].subject).toBe("A role that looks close");
  });

  it("finds a role's list for the runner; none for a role on nobody's list", async () => {
    expect(await listForRole(db, userId, `s2${tag}`)).toBe(listId);
    expect(await listForRole(db, userId, "elsewhere")).toBeNull();
  });

  it("prepares the recruiter's roles and the ones you add whatever their score; not one you dismissed", async () => {
    const [r1, s1, s2] = await Promise.all([jobId("r1"), jobId("s1"), jobId("s2")]);
    // Matching has seen them: the recruiter's role scored low, one suggestion ruled out by your filters, one scored well.
    await db.from("matches").insert([
      { user_id: userId, job_id: r1, hard_filter_passed: true, score: 41, status: "scored" },
      { user_id: userId, job_id: s1, hard_filter_passed: false, hard_filter_reason: "search filter: title", status: "filtered" },
      { user_id: userId, job_id: s2, hard_filter_passed: true, score: 88, status: "scored" },
    ]);
    expect(await wantedJobIds(db, userId)).toEqual([r1]);
    await setRoleChoice(db, userId, `s1${tag}`, "add");
    expect((await wantedJobIds(db, userId)).sort()).toEqual([r1, s1].sort());
    const wanted = await listWantedCandidates(db, userId, await wantedJobIds(db, userId));
    expect(wanted.map((c) => [c.job.source, c.job.external_id, c.score]).sort()).toEqual([["paraform", `r1${tag}`, 41], ["paraform", `s1${tag}`, 0]].sort());

    await setRoleChoice(db, userId, `s1${tag}`, "dismiss");
    expect(await wantedJobIds(db, userId)).toEqual([r1]);
    await expect(setRoleChoice(db, userId, "nowhere", "add")).rejects.toThrow(/isn't on any/);
  });

  it("shows To do each list: the recruiter's roles with their application and answers, and the best suggestion", async () => {
    const r1 = await jobId("r1");
    const { data: match } = await db.from("matches").select("id").eq("user_id", userId).eq("job_id", r1).single();
    const { data: app } = await db.from("applications").insert({ user_id: userId, job_id: r1, match_id: match!.id, status: "queued" }).select("id").single();
    await db.from("application_questions").insert([
      { application_id: app!.id, question: "Resume", bucket: "auto", field_type: "file", sort_order: 0 },
      { application_id: app!.id, question: "Largest feature you owned?", bucket: "drafted", field_type: "textarea", answer: "Jobrx, end to end.", sort_order: 1 },
    ]);
    // Once prepared it isn't a candidate any more.
    expect(await listWantedCandidates(db, userId, [r1])).toEqual([]);

    const [outreach] = await listOutreach(db, userId);
    expect(outreach).toMatchObject({ listId, recruiter: "Sam Recruiter", subject: "A role that looks close" });
    expect(outreach.roles).toEqual([
      expect.objectContaining({
        roleId: `r1${tag}`, title: "Full-Stack Product Engineer", score: 41,
        application: { id: app!.id, status: "queued", applyNote: null },
        answers: [{ question: "Largest feature you owned?", answer: "Jobrx, end to end." }],
      }),
    ]);
    // s1 was dismissed; s2 scored.
    expect(outreach.more.map((r) => [r.roleId, r.score])).toEqual([[`s2${tag}`, 88]]);
  });

  it("is nothing for a user who was never sent a list, even when someone else's list has the same roles", async () => {
    const other = randomUUID();
    await db.from("users").insert({ id: other, role: "member" });
    try {
      expect(await listOutreach(db, other)).toEqual([]);
      expect(await wantedJobIds(db, other)).toEqual([]);
      // The runner never opens another person's list.
      expect(await listForRole(db, other, `r1${tag}`)).toBeNull();
    } finally {
      await db.from("users").delete().eq("id", other);
    }
  });
});
