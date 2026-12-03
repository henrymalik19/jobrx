// The owner's alerts against the real schema: the ops_ tables are service-role only, egress adds up per day,
// every snapshot read works, and a check sends once and saves what it sent.
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { createClient } from "@supabase/supabase-js";
import type { Db } from "@/server/db/types";
import type { OutgoingEmail } from "@/server/integrations/email/smtp";
import { addEgress, databaseSize, egressByDay, insertEvent, latestRunsByUser, listEvents } from "@/server/modules/alerts/alerts.repository";
import { loadSnapshot, runWatch } from "@/server/modules/alerts/alerts.service";
import { NOTIFY_HEADER } from "@/server/modules/notifications/digest";
import type {} from "./setup";
import { testUser } from "./users";

const { url, anonKey, serviceRoleKey } = inject("supabase");
const db = createClient(url, serviceRoleKey) as unknown as Db;
const anon = createClient(url, anonKey) as unknown as Db;
const WORKER = "test_alerts";
let userId = "";
let cleanup: () => Promise<void> = async () => {};
let savedAlertKeys: string[] = [];

beforeAll(async () => {
  ({ id: userId, cleanup } = await testUser(db));
  savedAlertKeys = ((await db.from("ops_alerts").select("key")).data ?? []).map((r) => r.key);
});
afterAll(async () => {
  await db.from("worker_runs").delete().eq("worker", WORKER);
  await db.from("ops_egress").delete().eq("source", "test:alerts");
  await db.from("ops_events").delete().eq("kind", "test_event");
  // Alerts this file's check saved (the table is new, so nothing else writes it locally).
  const keep = savedAlertKeys.length ? `(${savedAlertKeys.map((k) => `"${k}"`).join(",")})` : null;
  await (keep ? db.from("ops_alerts").delete().not("key", "in", keep) : db.from("ops_alerts").delete().neq("key", ""));
  await cleanup();
});

describe("ops tables", () => {
  it("are closed to anyone but the service role", async () => {
    for (const table of ["ops_alerts", "ops_events", "ops_egress"] as const) {
      const { data, error } = await anon.from(table).select("*").limit(1);
      expect(error ?? (data?.length === 0 ? "empty" : null)).toBeTruthy();
    }
    expect((await anon.rpc("ops_database_size")).error).toBeTruthy();
    expect((await anon.rpc("ops_add_egress", { p_source: "x", p_bytes: 1, p_requests: 1 })).error).toBeTruthy();
  });

  it("adds egress up per day and source", async () => {
    const today = new Date().toISOString().slice(0, 10);
    const before = (await egressByDay(db, today)).find((d) => d.day === today)?.bytes ?? 0;
    await addEgress(db, "test:alerts", 1_000, 2);
    await addEgress(db, "test:alerts", 500, 1);
    const { data } = await db.from("ops_egress").select("bytes, requests").eq("source", "test:alerts").single();
    expect(data).toEqual({ bytes: 1_500, requests: 3 });
    expect((await egressByDay(db, today)).find((d) => d.day === today)?.bytes).toBe(before + 1_500);
  });

  it("reads the database size and saves events", async () => {
    expect(await databaseSize(db)).toBeGreaterThan(1e6);
    await insertEvent(db, "test_event", "list companies");
    const events = await listEvents(db, "test_event", new Date(Date.now() - 60_000));
    expect(events.map((e) => e.detail)).toEqual(["list companies"]);
  });
});

describe("latestRunsByUser", () => {
  it("keeps each user's newest finished run", async () => {
    const at = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
    await db.from("worker_runs").insert([
      { worker: WORKER, source: null, user_id: userId, started_at: at(30), finished_at: at(29), ok: true },
      { worker: WORKER, source: null, user_id: userId, started_at: at(10), finished_at: at(9), ok: false, error: "boom" },
      { worker: WORKER, source: null, user_id: null, started_at: at(20), finished_at: at(19), ok: true },
      { worker: WORKER, source: "greenhouse:x", user_id: null, started_at: at(5), finished_at: at(4), ok: false },
      { worker: WORKER, source: null, user_id: null, started_at: at(3) },
    ]);
    const runs = await latestRunsByUser(db, WORKER, new Date(Date.now() - 60 * 60_000));
    expect(runs.map((r) => [r.user_id, r.ok, r.error])).toEqual([
      [userId, false, "boom"],
      [null, true, null],
    ]);
  });
});

describe("runWatch", () => {
  it("reads a whole snapshot without errors", async () => {
    const lines: string[] = [];
    const s = await loadSnapshot(db, new Date(), (l) => lines.push(l));
    expect(lines).toEqual([]);
    expect(s.workers.map((w) => w.name)).toEqual(["discover", "match", "prepare", "track_email", "notify"]);
    expect(s.databaseBytes).toBeGreaterThan(0);
  });

  it("sends the digest every time, and an alert only for what changed", async () => {
    const sent: OutgoingEmail[] = [];
    const send = async (e: OutgoingEmail) => (sent.push(e), "id");
    const deps = { db, send, from: "Jobrx <no-reply@send.jobrx.ai>", to: "owner@example.test", log: () => {} };
    const now = new Date();
    const first = await runWatch({ ...deps, now, digest: true });
    expect(first.sent).toBe(true);
    expect(sent[0].subject).toMatch(/^Jobrx health: /);
    expect(sent[0].headers).toEqual({ [NOTIFY_HEADER]: "alert" });
    const { data } = await db.from("ops_alerts").select("key").is("cleared_at", null);
    expect((data ?? []).map((r) => r.key).sort()).toEqual([...first.problems].sort());
    // The same problems a minute later: nothing new to say.
    const again = await runWatch({ ...deps, now: new Date(now.getTime() + 60_000) });
    expect(again.sent).toBe(false);
    expect(sent).toHaveLength(1);
  });

  it("saves nothing when there's no way to send", async () => {
    const before = (await db.from("ops_alerts").select("key, updated_at")).data;
    await runWatch({ db, log: () => {}, to: "owner@example.test" });
    expect((await db.from("ops_alerts").select("key, updated_at")).data).toEqual(before);
  });
});
