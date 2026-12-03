// Reads and writes for the owner's alerts. Service role only: the ops_ tables have no row rules for anyone else.
import type { Db } from "@/server/db/types";
import { check, unwrap } from "@/server/core/errors";
import type { WorkerRun } from "@/server/modules/runs/run-health";
import type { AlertState } from "./checks";

/** Event kind for a query cancelled by the statement timeout. */
export const STATEMENT_TIMEOUT_EVENT = "statement_timeout";

/** Saves one event (`detail` is an operation's name, never data). */
export async function insertEvent(db: Db, kind: string, detail: string | null): Promise<void> {
  check(await db.from("ops_events").insert({ kind, detail: detail?.slice(0, 200) ?? null }), "record ops event");
}

/** Events of one kind since a time, the newest first. */
export async function listEvents(db: Db, kind: string, since: Date): Promise<{ detail: string | null; created_at: string }[]> {
  return unwrap(
    await db.from("ops_events").select("detail, created_at").eq("kind", kind).gte("created_at", since.toISOString()).order("created_at", { ascending: false }).limit(500),
    "list ops events",
  );
}

/** Adds what a process downloaded from Supabase to today's row for `source`. */
export async function addEgress(db: Db, source: string, bytes: number, requests: number): Promise<void> {
  check(await db.rpc("ops_add_egress", { p_source: source, p_bytes: Math.round(bytes), p_requests: requests }), "record egress");
}

/** Egress per UTC day (every source together) since a day (YYYY-MM-DD). */
export async function egressByDay(db: Db, sinceDay: string): Promise<{ day: string; bytes: number }[]> {
  const rows = unwrap(await db.from("ops_egress").select("day, bytes").gte("day", sinceDay), "list egress");
  const byDay = new Map<string, number>();
  for (const r of rows) byDay.set(r.day, (byDay.get(r.day) ?? 0) + Number(r.bytes));
  return [...byDay.entries()].map(([day, bytes]) => ({ day, bytes }));
}

/** The database's size in bytes. */
export async function databaseSize(db: Db): Promise<number> {
  const res = await db.rpc("ops_database_size");
  if (res.error) unwrap(res, "database size");
  return Number(res.data);
}

/** Each user's newest finished worker-level run of `worker` since a time (one row for workers that aren't per user). */
export async function latestRunsByUser(db: Db, worker: string, since: Date): Promise<(WorkerRun & { user_id: string | null })[]> {
  const rows = unwrap(
    await db
      .from("worker_runs")
      .select("user_id, started_at, finished_at, ok, error")
      .eq("worker", worker)
      .is("source", null)
      .not("ok", "is", null)
      .gte("started_at", since.toISOString())
      .order("started_at", { ascending: false })
      .limit(500),
    "latest runs by user",
  );
  const seen = new Set<string | null>();
  const out: (WorkerRun & { user_id: string | null })[] = [];
  for (const r of rows) {
    if (seen.has(r.user_id)) continue;
    seen.add(r.user_id);
    out.push({ ...r, counts: null });
  }
  return out;
}

/** Failed worker-level runs since a time. */
export async function failedRunsSince(db: Db, since: Date): Promise<{ worker: string; error: string | null; started_at: string }[]> {
  return unwrap(
    await db
      .from("worker_runs")
      .select("worker, error, started_at")
      .is("source", null)
      .eq("ok", false)
      .gte("started_at", since.toISOString())
      .order("started_at", { ascending: false })
      .limit(200),
    "failed runs",
  );
}

/** How many matches failed to score since a time. */
export async function countFailedScores(db: Db, since: Date): Promise<number> {
  const res = await db.from("matches").select("id", { count: "exact", head: true }).eq("status", "failed").gte("updated_at", since.toISOString());
  if (res.error) unwrap(res, "count failed scores");
  return res.count ?? 0;
}

/** Approved applications no runner has started, on sites a runner applies on: who, and when approved. */
export async function listWaitingApplications(db: Db, ats: readonly string[]): Promise<{ user_id: string; approved_at: string | null }[]> {
  return unwrap(
    await db
      .from("applications")
      .select("user_id, approved_at, jobs!inner()")
      .eq("status", "approved")
      .is("apply_step", null)
      .in("jobs.source", [...ats])
      .limit(1000),
    "list waiting applications",
  ) as unknown as { user_id: string; approved_at: string | null }[];
}

/** Every runner report (user settings `apply_runner` and `apply_runner:<id>`), for everyone. */
export async function listRunnerReports(db: Db, key: string): Promise<{ user_id: string; value: unknown }[]> {
  return unwrap(await db.from("user_settings").select("user_id, value").or(`key.eq.${key},key.like.${key}:*`), "list runner reports");
}

/** Every saved alert. */
export async function listAlerts(db: Db): Promise<AlertState[]> {
  return unwrap(await db.from("ops_alerts").select("key, summary, opened_at, last_sent_at, cleared_at"), "list alerts");
}

/** Saves alerts (by key). */
export async function saveAlerts(db: Db, rows: AlertState[]): Promise<void> {
  if (!rows.length) return;
  check(await db.from("ops_alerts").upsert(rows.map((r) => ({ ...r, updated_at: new Date().toISOString() }))), "save alerts");
}

/** Removes old events, egress rows and cleared alerts (the daily digest does this). */
export async function pruneOps(db: Db, now: Date): Promise<void> {
  const days = (n: number) => new Date(now.getTime() - n * 86_400_000);
  check(await db.from("ops_events").delete().lt("created_at", days(30).toISOString()), "prune ops events");
  check(await db.from("ops_egress").delete().lt("day", days(90).toISOString().slice(0, 10)), "prune egress");
  check(await db.from("ops_alerts").delete().lt("cleared_at", days(30).toISOString()), "prune alerts");
}
