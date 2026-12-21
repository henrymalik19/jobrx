// Row rules between two members, against a local Supabase: for every table that holds a user's rows (and the
// tables under them), one member can't read, change, take over, delete or add to another member's rows.
// The tables come from the database itself, so a new table with a user_id column fails here until it has a row
// below: decide its rules, then add it.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import type {} from "./setup";

const { url: URL, anonKey: ANON, serviceRoleKey: SERVICE } = inject("supabase");
const opts = { auth: { persistSession: false, autoRefreshToken: false } };
const service = createClient(URL, SERVICE, opts);

const tag = randomUUID().slice(0, 8);
const uniq = () => `${tag}-${randomUUID().slice(0, 8)}`;

/** The database's tables and views, with their columns (PostgREST's description of itself). */
const schema = (await fetch(`${URL}/rest/v1/`, { headers: { apikey: SERVICE, authorization: `Bearer ${SERVICE}` } }).then((r) => r.json())) as {
  definitions: Record<string, { properties: Record<string, unknown> }>;
};
const USER_TABLES = Object.entries(schema.definitions).filter(([, d]) => "user_id" in d.properties).map(([t]) => t).sort();

/** Views with a user_id, guarded by other tests (rls.test.ts: nobody reads public_applications directly). */
const VIEWS = ["public_applications"];
// worker_runs: a member's own runs are theirs alone, like every table here; discovery runs (no user_id) are shared,
// which member-writes.test.ts checks.

/** What a member's rows hang off: made for the first member by the service role. */
type Parents = { jobId: string; companyId: string; skillId: string; questionId: string; applicationId: string; employmentId: string };

/**
 * A row of the table for `userId`, the columns that find it again, and a change to try on it. For a table with a
 * user_id the change hands the row to the other member; for one under another table it rewrites a column.
 */
type Fixture = {
  row: (userId: string, p: Parents) => Record<string, unknown>;
  key?: (row: Record<string, unknown>) => Record<string, unknown>;
  change?: (otherUserId: string) => Record<string, unknown>;
};
const byUser = (...cols: string[]) => (r: Record<string, unknown>) => Object.fromEntries(["user_id", ...cols].map((c) => [c, r[c]]));

const FIXTURES: Record<string, Fixture> = {
  applications: { row: (user_id, p) => ({ user_id, job_id: p.jobId }) },
  apply_runs: { row: (user_id, p) => ({ user_id, application_id: p.applicationId, started_at: new Date().toISOString(), outcome: "submitted", folder: uniq(), files: [], failed_fields: [] }) },
  certifications: { row: (user_id) => ({ user_id, name: `Cert ${uniq()}` }) },
  educations: { row: (user_id) => ({ user_id, institution: `School ${uniq()}` }) },
  email_verifications: { row: (user_id) => ({ user_id, email: `${uniq()}@example.test`, token_hash: uniq(), expires_at: new Date(Date.now() + 3_600_000).toISOString() }) },
  emails: { row: (user_id) => ({ user_id, message_id: `<${uniq()}@example.test>`, received_at: new Date().toISOString() }) },
  employments: { row: (user_id) => ({ user_id, employer: `Employer ${uniq()}`, title: "Engineer", start_date: "2020-01-01" }) },
  field_mappings: { row: (user_id) => ({ user_id, ats: "greenhouse", company: uniq(), field_name: "question_1", label: "Label", value: { text: "x" }, source: "ai" }) },
  inbound_addresses: { row: (user_id) => ({ user_id, local_part: `u-${randomUUID().replace(/-/g, "").slice(0, 16)}` }), key: byUser() },
  inbound_emails: { row: (user_id) => ({ user_id, provider_id: uniq(), message_id: `<${uniq()}@example.test>`, received_at: new Date().toISOString(), headers: {} }) },
  lessons: { row: (user_id) => ({ user_id, rule: `Rule ${uniq()}` }) },
  llm_batch_requests: {
    row: (user_id, p) => ({ user_id, job_id: p.jobId, purpose: `test-${uniq()}`, model: "test-model", request_hash: uniq(), estimated_cost_usd: 0.01 }),
  },
  llm_calls: { row: (user_id) => ({ user_id, purpose: "test", model: "test-model" }) },
  match_criteria: { row: (user_id) => ({ user_id, roles: [], seniority: [], dealbreakers: [], excluded_companies: [] }), key: byUser() },
  matches: { row: (user_id, p) => ({ user_id, job_id: p.jobId, hard_filter_passed: true }) },
  notifications: { row: (user_id) => ({ user_id, kind: "runner_stuck", title: `Note ${uniq()}` }) },
  outreach: { row: (user_id) => ({ user_id, kind: "recruiter_message", message_id: `<${uniq()}@linkedin.test>`, message: "Private" }) },
  platforms: { row: (user_id) => ({ user_id, ats: "greenhouse" }), key: byUser("ats") },
  profile_skills: { row: (user_id, p) => ({ user_id, skill_id: p.skillId }), key: byUser("skill_id") },
  profiles: { row: (user_id) => ({ user_id, first_name: "Private" }), key: byUser() },
  recruiter_targets: { row: (user_id) => { const c = `Private ${uniq()}`; return { user_id, company: c, company_key: c.toLowerCase(), week: "2026-12-21" }; } },
  push_subscriptions: { row: (user_id) => ({ user_id, endpoint: `https://push.example.test/${uniq()}`, p256dh: "key", auth: "auth" }) },
  question_answers: { row: (user_id, p) => ({ user_id, question_id: p.questionId, value: { text: "private" } }), key: byUser("question_id") },
  resumes: { row: (user_id) => ({ user_id, label: `Resume ${uniq()}`, content: {}, kind: "imported", guard_problems: [] }) },
  user_companies: { row: (user_id, p) => ({ user_id, company_id: p.companyId }), key: byUser("company_id") },
  user_settings: { row: (user_id) => ({ user_id, key: `rls_test_${uniq()}`, value: { private: true } }), key: byUser("key") },
  work_authorizations: { row: (user_id) => ({ user_id, country: "US", authorized: true, requires_sponsorship: false }) },
  worker_runs: { row: (user_id) => ({ user_id, worker: "match", source: `rls-${uniq()}` }) },
};
/** Tables under a member's application or employment: the rules follow the parent's owner. */
const CHILD_FIXTURES: Record<string, Fixture> = {
  application_questions: { row: (_u, p) => ({ application_id: p.applicationId, question: `Private question ${uniq()}`, bucket: "auto" }), change: () => ({ question: "Changed" }) },
  application_evidence_items: { row: (_u, p) => ({ application_id: p.applicationId, kind: "screenshot" }), change: () => ({ kind: "user_attested" }) },
  employment_responsibilities: { row: (_u, p) => ({ employment_id: p.employmentId, text: `Private duty ${uniq()}` }), change: () => ({ text: "Changed" }) },
  employment_skills: { row: (_u, p) => ({ employment_id: p.employmentId, skill_id: p.skillId }), key: (r) => ({ employment_id: r.employment_id, skill_id: r.skill_id }) },
};
const ALL = { ...FIXTURES, ...CHILD_FIXTURES };

const users: string[] = [];
const cleanup: (() => PromiseLike<unknown>)[] = [];
let mine: SupabaseClient; // the member whose rows these are
let theirs: SupabaseClient; // the other member
let ownerId = "";
let otherId = "";
const parents = {} as Parents;
/** Each table's seeded row, as the database returned it. */
const seeded = new Map<string, Record<string, unknown>>();

async function member(): Promise<{ id: string; db: SupabaseClient }> {
  const email = `rls-${uniq()}@example.test`;
  const password = randomUUID();
  const { data, error } = await service.auth.admin.createUser({ email, password, email_confirm: true });
  if (error) throw error;
  users.push(data.user.id);
  const { error: e } = await service.from("users").insert({ id: data.user.id, role: "member" });
  if (e) throw e;
  const db = createClient(URL, ANON, opts);
  const { error: signInErr } = await db.auth.signInWithPassword({ email, password });
  if (signInErr) throw signInErr;
  return { id: data.user.id, db };
}

async function insert(table: string, row: Record<string, unknown>): Promise<Record<string, unknown>> {
  const { data, error } = await service.from(table).upsert(row).select().single();
  if (error) throw new Error(`${table}: ${error.message}`);
  return data;
}

const keyOf = (table: string, row: Record<string, unknown>) => ALL[table].key?.(row) ?? { id: row.id };

beforeAll(async () => {
  ({ id: ownerId, db: mine } = await member());
  ({ id: otherId, db: theirs } = await member());
  // Shared rows the member's rows point at.
  const company = await insert("companies", { name: `RLS Co ${tag}`, ats: "greenhouse", board_token: `rls-${tag}`, other_names: [] });
  cleanup.push(() => service.from("companies").delete().eq("id", company.id));
  const job = await insert("jobs", { company_id: company.id, company_name: `RLS Co ${tag}`, source: "greenhouse", external_id: `rls-${tag}`, url: `https://example.test/rls/${tag}`, title: "Engineer", dedup_key: `rls-${tag}` });
  cleanup.push(() => service.from("jobs").delete().eq("id", job.id));
  const skill = await insert("skills", { name: `RLS skill ${tag}`, normalized: `rls skill ${tag}` });
  cleanup.push(() => service.from("skills").delete().eq("id", skill.id));
  const { data: question, error } = await service.from("questions").select("id").limit(1).single();
  if (error) throw new Error(`a question to answer (the questions table is seeded by migrations): ${error.message}`);
  Object.assign(parents, { jobId: job.id, companyId: company.id, skillId: skill.id, questionId: question.id });
  // The member's application and employment come first: other rows hang off them.
  for (const table of ["applications", "employments"]) seeded.set(table, await insert(table, FIXTURES[table].row(ownerId, parents)));
  parents.applicationId = seeded.get("applications")!.id as string;
  parents.employmentId = seeded.get("employments")!.id as string;
  for (const [table, f] of Object.entries(ALL)) if (!seeded.has(table)) seeded.set(table, await insert(table, f.row(ownerId, parents)));
});

afterAll(async () => {
  // A member's rows go with them; then the shared rows they pointed at.
  await service.from("users").delete().in("id", users);
  for (const id of users) await service.auth.admin.deleteUser(id);
  for (const undo of cleanup.reverse()) await undo();
});

describe("row rules between members", () => {
  it("cover every table that holds a user's rows", () => {
    expect(USER_TABLES.length).toBeGreaterThan(10);
    const covered = new Set([...Object.keys(FIXTURES), ...VIEWS]);
    expect(USER_TABLES.filter((t) => !covered.has(t)), "a table with user_id has no row in FIXTURES").toEqual([]);
  });

  it.each(Object.keys(ALL))("another member can't read %s", async (table) => {
    const key = keyOf(table, seeded.get(table)!);
    const { data, error } = await theirs.from(table).select("*").match(key);
    if (!error) expect(data).toEqual([]);
    // Not even a count.
    const { count } = await theirs.from(table).select("*", { count: "exact", head: true }).match(key);
    expect(count ?? 0).toBe(0);
  });

  it.each(Object.keys(ALL))("another member can't change, take over or delete a row of %s", async (table) => {
    const before = seeded.get(table)!;
    const key = keyOf(table, before);
    const change = ALL[table].change?.(otherId) ?? (table in FIXTURES ? { user_id: otherId } : null);
    if (change) await theirs.from(table).update(change).match(key);
    await theirs.from(table).delete().match(key);
    const { data } = await service.from(table).select("*").match(key);
    expect(data, "the row is gone or was changed").toHaveLength(1);
    for (const col of Object.keys(change ?? {})) expect(data![0][col]).toEqual(before[col]);
  });

  it.each(Object.keys(ALL))("another member can't add a row to %s for the member", async (table) => {
    // Fresh values, so only the rules (not a duplicate key) can refuse it.
    // (A table keyed by user alone already has the member's row: there, that row must be the only one.)
    const row = ALL[table].row(ownerId, parents);
    const { data } = await theirs.from(table).insert(row).select();
    expect(data ?? []).toEqual([]);
    const keyed = !!ALL[table].key;
    const find = keyed ? keyOf(table, row) : Object.fromEntries(Object.entries(row).filter(([, v]) => typeof v !== "object"));
    let query = service.from(table).select("*", { count: "exact", head: true }).match(find);
    // Rows found by their id: any but the seeded one is new.
    if (!keyed) query = query.neq("id", seeded.get(table)!.id as string);
    const already = keyed && JSON.stringify(find) === JSON.stringify(keyOf(table, seeded.get(table)!));
    const { count } = await query;
    expect(count).toBe(already ? 1 : 0);
  });

  it("the member does see their own rows, so the checks above aren't empty", async () => {
    // Tables no member reads directly: what's in them is read by the server for you.
    const serverOnly = ["email_verifications"];
    for (const table of Object.keys(ALL).filter((t) => !serverOnly.includes(t))) {
      const { data, error } = await mine.from(table).select("*").match(keyOf(table, seeded.get(table)!));
      expect(error, table).toBeNull();
      expect(data, table).toHaveLength(1);
    }
  });
});
