// What a member may write, against a local Supabase (migration 20261212000000_member_write_limits), acting as two
// real signed-in members over the API:
//   - the shared catalogs (companies, skills, skill aliases, questions, question aliases) are read-only for them,
//     so nobody's delete cascades into someone else's skills or answers; the server still adds to them
//   - llm_calls (what the Claude cap adds up) can be read and added to, never changed, removed or made negative
//   - llm_batch_requests (waiting ones count against the cap) are read-only: only the service role writes them
//   - worker_runs: the shared discovery runs and your own, not someone else's
//   - a resume PDF is read through the application it belongs to, not whatever path your resume row names
//   - the server-side writers check what they're given: a company's limit only from your skipped application,
//     a skill merge only between your own skills, a closed LinkedIn posting only expires your application
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import type { Db } from "@/server/db/types";
import { ValidationError } from "@/server/core/errors";
import { saveApplyLimit } from "@/server/modules/companies/apply-limits";
import { markPostingClosed } from "@/server/modules/apply/posting-closed";
import { addSkills, mergeSkills } from "@/server/modules/profile/profile.service";
import type {} from "./setup";

const { url: URL, anonKey: ANON, serviceRoleKey: SERVICE } = inject("supabase");
const opts = { auth: { persistSession: false, autoRefreshToken: false } };
const service = createClient(URL, SERVICE, opts);
const admin = service as unknown as Db;
const tag = randomUUID().slice(0, 8);

const userIds: string[] = [];
let alice: SupabaseClient;
let bob: SupabaseClient;
let aliceId = "";
let bobId = "";
let companyId = "";
let skillId = "";
let questionId = "";
const jobIds: string[] = [];

async function member(): Promise<{ client: SupabaseClient; id: string }> {
  const email = `member-${randomUUID()}@example.test`;
  const password = randomUUID();
  const { data, error } = await service.auth.admin.createUser({ email, password, email_confirm: true });
  if (error) throw error;
  userIds.push(data.user.id);
  await service.from("users").insert({ id: data.user.id, role: "member" });
  const client = createClient(URL, ANON, opts);
  const { error: signInErr } = await client.auth.signInWithPassword({ email, password });
  if (signInErr) throw signInErr;
  return { client, id: data.user.id };
}

async function job(source: string, key: string) {
  const { data, error } = await service
    .from("jobs")
    .insert({ company_id: companyId, company_name: `Sharedco ${tag}`, source, external_id: `${Date.now()}${Math.floor(Math.random() * 1e6)}`, url: `https://example.test/${tag}/${key}`, title: `Engineer ${key}`, dedup_key: `${tag}-${key}` })
    .select("id")
    .single();
  if (error) throw error;
  jobIds.push(data.id);
  return data.id as string;
}

async function application(userId: string, jobId: string, status = "queued") {
  const { data, error } = await service.from("applications").insert({ user_id: userId, job_id: jobId, status }).select("id").single();
  if (error) throw error;
  return data.id as string;
}

beforeAll(async () => {
  ({ client: alice, id: aliceId } = await member());
  ({ client: bob, id: bobId } = await member());
  const { data: company } = await service.from("companies").insert({ name: `Sharedco ${tag}`, ats: "greenhouse", board_token: `shared${tag}` }).select("id").single();
  companyId = company!.id;
  const { data: skill } = await service.from("skills").insert({ name: `Skill ${tag}`, normalized: `skill ${tag}` }).select("id").single();
  skillId = skill!.id;
  const { data: question } = await service
    .from("questions")
    .insert({ key: `q_${tag}`, label: `Question ${tag}?`, category: "other", answer_type: "text", answer_source: "answer" })
    .select("id")
    .single();
  questionId = question!.id;
  await service.from("profile_skills").insert({ user_id: aliceId, skill_id: skillId });
  await service.from("question_answers").insert({ user_id: aliceId, question_id: questionId, value: "Yes" });
});

afterAll(async () => {
  await service.from("applications").delete().in("job_id", jobIds);
  await service.from("jobs").delete().in("id", jobIds);
  await service.from("llm_calls").delete().in("user_id", userIds);
  await service.from("worker_runs").delete().in("user_id", userIds);
  await service.from("questions").delete().eq("id", questionId);
  await service.from("skill_aliases").delete().like("alias", `%${tag}%`);
  await service.from("skills").delete().like("normalized", `%${tag}%`);
  await service.from("companies").delete().eq("id", companyId);
  await service.from("users").delete().in("id", userIds);
  for (const id of userIds) await service.auth.admin.deleteUser(id);
});

describe("the shared catalogs", () => {
  it("are read by members", async () => {
    expect((await bob.from("companies").select("id").eq("id", companyId)).data).toHaveLength(1);
    expect((await bob.from("skills").select("id").eq("id", skillId)).data).toHaveLength(1);
    expect((await bob.from("questions").select("id").eq("id", questionId)).data).toHaveLength(1);
  });

  it("can't be changed or emptied by a member, so nobody else's skills or answers go with them", async () => {
    await bob.from("skills").delete().eq("id", skillId);
    await bob.from("questions").delete().eq("id", questionId);
    await bob.from("companies").update({ board_token: "evil", apply_limit: 1, apply_limit_days: 365 }).eq("id", companyId);
    await bob.from("skills").update({ name: "Hacked" }).eq("id", skillId);

    expect((await service.from("profile_skills").select("skill_id").eq("user_id", aliceId)).data).toEqual([{ skill_id: skillId }]);
    expect((await service.from("question_answers").select("value").eq("user_id", aliceId)).data).toEqual([{ value: "Yes" }]);
    const { data: company } = await service.from("companies").select("board_token, apply_limit").eq("id", companyId).single();
    expect(company).toEqual({ board_token: `shared${tag}`, apply_limit: null });
    expect((await service.from("skills").select("name").eq("id", skillId).single()).data!.name).toBe(`Skill ${tag}`);
  });

  it("can't be added to by a member directly", async () => {
    for (const [table, row] of [
      ["companies", { name: `Bobco ${tag}`, ats: "other" }],
      ["skills", { name: `Bob skill ${tag}`, normalized: `bob skill ${tag}` }],
      ["skill_aliases", { alias: `bob alias ${tag}`, skill_id: skillId }],
      ["questions", { key: `bob_${tag}`, label: "Bob?", category: "other", answer_type: "text", answer_source: "answer" }],
      ["question_aliases", { normalized_text: `bob wording ${tag}`, question_id: questionId, confirmed: true }],
    ] as const) {
      const { error } = await bob.from(table).insert(row as never);
      expect(error, table).not.toBeNull();
    }
  });

  it("still take a member's new skills through the server, as plain names", async () => {
    const added = await addSkills(bob as unknown as Db, admin, bobId, `Rust ${tag}, <b>Zig ${tag}</b>`);
    expect(added).toBe(2);
    const { data } = await service.from("skills").select("name").in("normalized", [`rust ${tag}`, `zig ${tag}`]).order("name");
    expect(data!.map((s) => s.name)).toEqual([`Rust ${tag}`, `Zig ${tag}`]);
    await expect(addSkills(bob as unknown as Db, admin, bobId, "x".repeat(200))).rejects.toThrow(ValidationError);
  });

  it("merge only between skills the member has", async () => {
    // Bob doesn't have the shared skill: merging it into his own would repoint it for everyone.
    const { data: rust } = await service.from("skills").select("id").eq("normalized", `rust ${tag}`).single();
    await expect(mergeSkills(bob as unknown as Db, admin, bobId, rust!.id, [skillId])).rejects.toThrow(/your own skills/);
    const { data: alias } = await service.from("skill_aliases").select("skill_id").eq("alias", `skill ${tag}`).maybeSingle();
    expect(alias).toBeNull();
  });
});

describe("llm_calls", () => {
  it("are added and read by their member, never changed, removed or made negative", async () => {
    const { error: added } = await bob.from("llm_calls").insert({ purpose: "score", model: "test", cost_usd: 2 });
    expect(added).toBeNull();
    await bob.from("llm_calls").delete().eq("user_id", bobId);
    await bob.from("llm_calls").update({ cost_usd: 0 }).eq("user_id", bobId);
    const { error: negative } = await bob.from("llm_calls").insert({ purpose: "score", model: "test", cost_usd: -100 });
    expect(negative).not.toBeNull();
    const { data } = await bob.from("llm_calls").select("cost_usd").eq("user_id", bobId);
    expect(data!.map((r) => Number(r.cost_usd))).toEqual([2]);
    // Nobody else's.
    expect((await alice.from("llm_calls").select("id").eq("user_id", bobId)).data).toEqual([]);
  });
});

describe("llm_batch_requests", () => {
  it("are read by their member, never added, changed or removed (a waiting one counts against the cap)", async () => {
    const jobId = await job("greenhouse", "batch");
    const { error: seeded } = await service
      .from("llm_batch_requests")
      .insert({ user_id: bobId, job_id: jobId, purpose: "draft", model: "test", request_hash: "h", status: "submitted", estimated_cost_usd: 3 });
    expect(seeded).toBeNull();
    await bob.from("llm_batch_requests").delete().eq("user_id", bobId);
    await bob.from("llm_batch_requests").update({ status: "failed", estimated_cost_usd: 0 }).eq("user_id", bobId);
    const { error: added } = await bob
      .from("llm_batch_requests")
      .insert({ user_id: bobId, job_id: jobId, purpose: "tailor", model: "test", request_hash: "h", estimated_cost_usd: 0 });
    expect(added).not.toBeNull();
    const { data } = await bob.from("llm_batch_requests").select("purpose, status, estimated_cost_usd").eq("user_id", bobId);
    expect(data!.map((r) => ({ ...r, estimated_cost_usd: Number(r.estimated_cost_usd) }))).toEqual([{ purpose: "draft", status: "submitted", estimated_cost_usd: 3 }]);
  });
});

describe("worker_runs", () => {
  it("shows a member the discovery runs and their own, not someone else's", async () => {
    const { data: runs } = await service
      .from("worker_runs")
      .insert([{ worker: "match", user_id: aliceId }, { worker: "match", user_id: bobId }])
      .select("id, user_id");
    const ids = runs!.map((r) => r.id);
    const { data: seen } = await bob.from("worker_runs").select("user_id").in("id", ids);
    expect(seen).toEqual([{ user_id: bobId }]);
    const { data: discovery } = await bob.from("worker_runs").select("id").is("user_id", null).limit(1);
    expect(discovery).not.toBeNull();
  });
});

describe("resume PDFs", () => {
  it("are read through the application they belong to, not the path a resume row names", async () => {
    const aliceApp = await application(aliceId, await job("greenhouse", "resume-alice"));
    const bobApp = await application(bobId, await job("greenhouse", "resume-bob"));
    const pdf = new TextEncoder().encode("%PDF-1.4 test");
    for (const id of [aliceApp, bobApp]) {
      const { error } = await service.storage.from("resumes").upload(`applications/${id}.pdf`, pdf, { contentType: "application/pdf", upsert: true });
      if (error) throw error;
    }
    try {
      // Bob's resume row names Alice's file.
      const { error: rowErr } = await bob.from("resumes").insert({ application_id: bobApp, kind: "tailored", label: "x", content: {}, pdf_path: `applications/${aliceApp}.pdf` });
      expect(rowErr).toBeNull();
      expect((await bob.storage.from("resumes").download(`applications/${aliceApp}.pdf`)).data).toBeNull();
      expect((await bob.storage.from("resumes").download(`applications/${bobApp}.pdf`)).data).not.toBeNull();
    } finally {
      await service.storage.from("resumes").remove([`applications/${aliceApp}.pdf`, `applications/${bobApp}.pdf`]);
      await service.from("resumes").delete().in("application_id", [aliceApp, bobApp]);
    }
  });

  it("are written and replaced by their member (Rebuild), only at their own application's path", async () => {
    const aliceApp = await application(aliceId, await job("greenhouse", "upload-alice"));
    const bobApp = await application(bobId, await job("greenhouse", "upload-bob"));
    const pdf = (text: string) => new TextEncoder().encode(`%PDF-1.4 ${text}`);
    const put = (who: SupabaseClient, id: string, text: string) =>
      who.storage.from("resumes").upload(`applications/${id}.pdf`, pdf(text), { contentType: "application/pdf", upsert: true });
    try {
      // New, then replaced: what Rebuild does.
      expect((await put(bob, bobApp, "first")).error).toBeNull();
      expect((await put(bob, bobApp, "second")).error).toBeNull();
      const got = await bob.storage.from("resumes").download(`applications/${bobApp}.pdf`);
      expect(await got.data!.text()).toBe("%PDF-1.4 second");
      // Not at someone else's application, new or existing, nor anywhere else in the bucket.
      expect((await put(bob, aliceApp, "mine now")).error).not.toBeNull();
      expect((await put(alice, aliceApp, "alice")).error).toBeNull();
      expect((await put(bob, aliceApp, "overwrite")).error).not.toBeNull();
      expect(await (await alice.storage.from("resumes").download(`applications/${aliceApp}.pdf`)).data!.text()).toBe("%PDF-1.4 alice");
      expect((await bob.storage.from("resumes").upload(`elsewhere/${tag}.pdf`, pdf("x"), { contentType: "application/pdf" })).error).not.toBeNull();
    } finally {
      await service.storage.from("resumes").remove([`applications/${aliceApp}.pdf`, `applications/${bobApp}.pdf`]);
    }
  });
});

describe("a company's apply limit, saved by the server for the runner", () => {
  const said = "You have reached the application limit. We are limiting applications to a total of 2 jobs over a span of 60 days.";

  it("is saved only from the member's own skipped application", async () => {
    const queued = await application(bobId, await job("greenhouse", "limit-queued"));
    await expect(saveApplyLimit(admin, bob as unknown as Db, bobId, queued, said)).rejects.toThrow(/skipped/);
    const alices = await application(aliceId, await job("greenhouse", "limit-alice"), "skipped");
    await expect(saveApplyLimit(admin, bob as unknown as Db, bobId, alices, said)).rejects.toThrow(/no such application/i);
    const skipped = await application(bobId, await job("greenhouse", "limit-skipped"), "skipped");
    expect(await saveApplyLimit(admin, bob as unknown as Db, bobId, skipped, "We don't take applications from you.")).toBeNull();
    expect(await saveApplyLimit(admin, bob as unknown as Db, bobId, skipped, said)).toEqual({ count: 2, days: 60 });
    const { data } = await service.from("companies").select("apply_limit, apply_limit_days").eq("id", companyId).single();
    expect(data).toEqual({ apply_limit: 2, apply_limit_days: 60 });
    await service.from("companies").update({ apply_limit: null, apply_limit_days: null }).eq("id", companyId);
  });
});

describe("a closed LinkedIn posting, reported by one member", () => {
  it("expires only their application, and closes the shared job only when the server's own check agrees", async () => {
    const jobId = await job("linkedin", "closed");
    const bobs = await application(bobId, jobId, "approved");
    const alices = await application(aliceId, jobId, "queued");

    // The server can't tell (LinkedIn blocked it): Bob's application expires, the job stays open for Alice.
    expect(await markPostingClosed(bob as unknown as Db, admin, bobId, bobs, async () => "unknown")).toEqual({ expired: true, closed: false });
    const statuses = async () =>
      Object.fromEntries(((await service.from("applications").select("id, status").in("id", [bobs, alices])).data ?? []).map((r) => [r.id, r.status]));
    expect(await statuses()).toEqual({ [bobs]: "expired", [alices]: "queued" });
    expect((await service.from("jobs").select("closed_at").eq("id", jobId).single()).data!.closed_at).toBeNull();

    // Open says the posting: still open.
    expect(await markPostingClosed(bob as unknown as Db, admin, bobId, bobs, async () => "open")).toEqual({ expired: false, closed: false });
    // The posting itself says closed: the job is marked closed, once.
    expect(await markPostingClosed(bob as unknown as Db, admin, bobId, bobs, async () => "closed")).toEqual({ expired: false, closed: true });
    expect((await service.from("jobs").select("closed_at").eq("id", jobId).single()).data!.closed_at).not.toBeNull();
    expect(await markPostingClosed(bob as unknown as Db, admin, bobId, bobs, async () => "closed")).toEqual({ expired: false, closed: false });

    // Someone else's application: refused.
    await expect(markPostingClosed(bob as unknown as Db, admin, bobId, alices, async () => "closed")).rejects.toThrow(/no such application/i);
  });
});
