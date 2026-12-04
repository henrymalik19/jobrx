// The apply runner's API (/api/runner/*) against a local Supabase, calling the route handlers as Next does:
//   - no token, a made-up token: 401; signed in but not a member, or a member whose access was removed: 403
//   - a member reaches only their own rows: another member's application or notification is refused
//   - posting-closed expires the member's own LinkedIn application; the shared job closes only on the server's own check
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { createClient } from "@supabase/supabase-js";
import type {} from "./setup";

const { url: URL, anonKey: ANON, serviceRoleKey: SERVICE } = inject("supabase");
const opts = { auth: { persistSession: false, autoRefreshToken: false } };
const service = createClient(URL, SERVICE, opts);

// The routes read the server's environment once: the local stack, nothing else.
Object.assign(process.env, { SUPABASE_URL: URL, SUPABASE_ANON_KEY: ANON, SUPABASE_SERVICE_ROLE_KEY: SERVICE, OWNER_USER_ID: randomUUID() });
const postingClosed = (await import("@/app/api/runner/posting-closed/route")).POST;
const push = (await import("@/app/api/runner/push/route")).POST;

const tag = randomUUID().slice(0, 8);
const users: string[] = [];
const jobIds: string[] = [];

/** A signed-in account and its access token; a member unless `member` is false, removed when `removed`. */
async function account(as: { member?: boolean; removed?: boolean } = {}): Promise<{ id: string; token: string }> {
  const email = `runner-api-${tag}-${randomUUID().slice(0, 6)}@example.test`;
  const password = randomUUID();
  const { data, error } = await service.auth.admin.createUser({ email, password, email_confirm: true });
  if (error) throw error;
  users.push(data.user.id);
  if (as.member !== false) {
    const { error: e } = await service.from("users").insert({ id: data.user.id, role: "member", ...(as.removed ? { removed_at: new Date().toISOString() } : {}) });
    if (e) throw e;
  }
  const client = createClient(URL, ANON, opts);
  const { data: session, error: signInErr } = await client.auth.signInWithPassword({ email, password });
  if (signInErr) throw signInErr;
  return { id: data.user.id, token: session.session!.access_token };
}

/** An application of the user's to a job from `source`. */
async function application(userId: string, source: "linkedin" | "greenhouse"): Promise<{ id: string; jobId: string }> {
  const key = `${tag}-${randomUUID().slice(0, 8)}`;
  const { data: job, error } = await service.from("jobs").insert({ company_name: `RunnerApi ${tag}`, source, external_id: key, url: `https://example.test/${key}`, title: "Engineer", dedup_key: key }).select("id").single();
  if (error) throw error;
  jobIds.push(job.id);
  const { data: app, error: e } = await service.from("applications").insert({ user_id: userId, job_id: job.id }).select("id").single();
  if (e) throw e;
  return { id: app.id, jobId: job.id };
}

const call = (handler: (r: Request) => Promise<Response>, body: unknown, token?: string) =>
  handler(new Request("http://localhost/api/runner", {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  }));

let member: { id: string; token: string };
let other: { id: string; token: string };

beforeAll(async () => {
  member = await account();
  other = await account();
});

afterAll(async () => {
  await service.from("applications").delete().in("job_id", jobIds);
  await service.from("jobs").delete().in("id", jobIds);
  await service.from("users").delete().in("id", users);
  for (const id of users) await service.auth.admin.deleteUser(id);
});

describe("runner API sign-in", () => {
  const body = { applicationId: randomUUID() };

  it("refuses a request without a token", async () => {
    expect((await call(postingClosed, body)).status).toBe(401);
  });

  it("refuses a made-up token", async () => {
    expect((await call(postingClosed, body, "not-a-real-token")).status).toBe(401);
    expect((await call(push, { notificationId: randomUUID() }, "not-a-real-token")).status).toBe(401);
  });

  it("refuses an account that isn't a member", async () => {
    const outsider = await account({ member: false });
    expect((await call(postingClosed, body, outsider.token)).status).toBe(403);
  });

  it("refuses a member whose access was removed", async () => {
    const removed = await account({ removed: true });
    expect((await call(postingClosed, body, removed.token)).status).toBe(403);
  });

  it("lets a member in, then checks what they sent", async () => {
    expect((await call(postingClosed, { applicationId: "not-a-uuid" }, member.token)).status).toBe(400);
    expect((await call(push, {}, member.token)).status).toBe(400);
  });
});

describe("runner API, as a member", () => {
  it("expires the member's own LinkedIn application, once, but leaves the shared job open on their word alone", async () => {
    // Its id isn't a LinkedIn number, so the server's own look at the posting finds nothing (and asks no one).
    const app = await application(member.id, "linkedin");
    const first = await call(postingClosed, { applicationId: app.id }, member.token);
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ expired: true, closed: false });
    expect((await service.from("applications").select("status").eq("id", app.id).single()).data?.status).toBe("expired");
    expect((await service.from("jobs").select("closed_at").eq("id", app.jobId).single()).data?.closed_at).toBeNull();
    expect(await (await call(postingClosed, { applicationId: app.id }, member.token)).json()).toEqual({ expired: false, closed: false });
  });

  it("won't close the job of another member's application", async () => {
    const theirs = await application(other.id, "linkedin");
    const res = await call(postingClosed, { applicationId: theirs.id }, member.token);
    expect(res.status).toBe(409);
    const { data } = await service.from("jobs").select("closed_at").eq("id", theirs.jobId).single();
    expect(data?.closed_at).toBeNull();
  });

  it("won't close a posting that isn't LinkedIn's", async () => {
    const app = await application(member.id, "greenhouse");
    expect((await call(postingClosed, { applicationId: app.id }, member.token)).status).toBe(409);
  });

  it("won't send another member's notification to a phone", async () => {
    const { data: n, error } = await service.from("notifications").insert({ user_id: other.id, kind: "runner_stuck", title: "Theirs" }).select("id").single();
    if (error) throw error;
    expect((await call(push, { notificationId: n.id }, member.token)).status).toBe(404);
  });

  it("sends nothing for an old notification, so a replayed request can't send it again", async () => {
    const created_at = new Date(Date.now() - 10 * 60_000).toISOString();
    const { data: n, error } = await service.from("notifications").insert({ user_id: member.id, kind: "runner_stuck", title: "Old", created_at }).select("id").single();
    if (error) throw error;
    const res = await call(push, { notificationId: n.id }, member.token);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ reached: 0 });
  });
});
