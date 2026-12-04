// Resend's webhook for forwarded mail (POST /api/inbound/resend), called as Next calls it, against a local Supabase.
// The e2e test covers an unsigned call and mail for nobody; this covers the answers around them:
//   - receiving not set up (no webhook secret or API key): 503, so Resend retries once it is
//   - a bad signature: 401; signed, but not JSON: 400
import { createHmac, randomUUID } from "node:crypto";
import { afterAll, describe, expect, inject, it, vi } from "vitest";
import type {} from "./setup";

const { url: URL, anonKey: ANON, serviceRoleKey: SERVICE } = inject("supabase");
/** A test secret and key, not real ones: nothing here reaches Resend. */
const SECRET = `whsec_${Buffer.from(`inbound-test-${randomUUID()}`).toString("base64")}`;
const saved = { secret: process.env.RESEND_WEBHOOK_SECRET, key: process.env.RESEND_API_KEY };

/** The route, loaded afresh with this environment (the server reads it once). */
async function route(receiving: boolean) {
  Object.assign(process.env, { SUPABASE_URL: URL, SUPABASE_ANON_KEY: ANON, SUPABASE_SERVICE_ROLE_KEY: SERVICE, OWNER_USER_ID: randomUUID() });
  if (receiving) Object.assign(process.env, { RESEND_WEBHOOK_SECRET: SECRET, RESEND_API_KEY: "re_test_not_a_key" });
  else {
    delete process.env.RESEND_WEBHOOK_SECRET;
    delete process.env.RESEND_API_KEY;
  }
  vi.resetModules();
  return (await import("@/app/api/inbound/resend/route")).POST;
}

/** A webhook call, signed with `secret` as Resend (Svix) signs it. */
function call(handler: Awaited<ReturnType<typeof route>>, body: string, secret = SECRET) {
  const id = `msg_${randomUUID()}`;
  const timestamp = String(Math.floor(Date.now() / 1000));
  const sig = createHmac("sha256", Buffer.from(secret.replace(/^whsec_/, ""), "base64")).update(`${id}.${timestamp}.${body}`).digest("base64");
  // The handler takes a NextRequest; a plain Request carries all it reads.
  return handler(new Request("http://localhost/api/inbound/resend", {
    method: "POST",
    headers: { "content-type": "application/json", "svix-id": id, "svix-timestamp": timestamp, "svix-signature": `v1,${sig}` },
    body,
  }) as Parameters<typeof handler>[0]);
}

afterAll(() => {
  for (const [name, value] of [["RESEND_WEBHOOK_SECRET", saved.secret], ["RESEND_API_KEY", saved.key]] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

describe("inbound mail webhook", () => {
  it("answers 503 until receiving is set up, so Resend tries again later", async () => {
    const handler = await route(false);
    const res = await call(handler, JSON.stringify({ type: "email.received", data: {} }));
    expect(res.status).toBe(503);
  });

  it("refuses a call signed with another secret", async () => {
    const handler = await route(true);
    const other = `whsec_${Buffer.from("not-the-secret").toString("base64")}`;
    expect((await call(handler, JSON.stringify({ type: "email.received", data: {} }), other)).status).toBe(401);
  });

  it("refuses a signed body that isn't JSON", async () => {
    const handler = await route(true);
    const res = await call(handler, "this is not json");
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "not JSON" });
  });
});
