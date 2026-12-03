import type { Db, Json } from "@/server/db/types";
import type { SourceStatus, WorkerRun } from "@/server/modules/runs/run-health";
import { check, unwrap } from "@/server/core/errors";

/** Final state written to a `runs` row. */
export type RunResult = {
  ok: boolean;
  counts: Record<string, number>;
  error?: string;
  /** A few examples worth showing (e.g. titles discovery skipped, with the reason). */
  samples?: FilteredSample[];
};

/** One job discovery skipped, and why. */
export type FilteredSample = { title: string; company: string; reason: string };

/**
 * Opens a `runs` row and returns its id.
 *
 * @param source - `null` for the worker-level row, or a source key like `greenhouse:stripe`.
 * @param userId - The user a per-user run (match, prepare, notify) is for.
 */
export async function startRun(db: Db, worker: string, source: string | null, userId: string | null = null): Promise<string> {
  return unwrap(await db.from("worker_runs").insert({ worker, source, user_id: userId }).select("id").single(), "start run").id;
}

/** Closes a `runs` row with its outcome. Errors are truncated to 500 characters. */
export async function finishRun(db: Db, id: string, result: RunResult): Promise<void> {
  check(
    await db
      .from("worker_runs")
      .update({
        finished_at: new Date().toISOString(),
        ok: result.ok,
        counts: result.counts as Json,
        samples: (result.samples ?? null) as Json,
        error: result.error?.slice(0, 500) ?? null,
      })
      .eq("id", id),
    "finish run",
  );
}

/**
 * Marks runs that never finished (the process was killed, e.g. by a redeploy)
 * as failed, so Health and backoff see them. Only touches runs started before
 * `startedBefore`, never a run that may still be going.
 *
 * @returns How many runs were closed.
 */
export async function failInterruptedRuns(db: Db, worker: string, startedBefore: Date): Promise<number> {
  const rows = unwrap(
    await db
      .from("worker_runs")
      .update({ finished_at: new Date().toISOString(), ok: false, error: "interrupted (no finish recorded)" })
      .eq("worker", worker)
      .is("finished_at", null)
      .lt("started_at", startedBefore.toISOString())
      .select("id"),
    "fail interrupted runs",
  );
  return rows.length;
}

/** Latest status of every source of a worker, from the `worker_source_statuses` view. */
export async function listSourceStatus(db: Db, worker: string): Promise<SourceStatus[]> {
  const rows = unwrap(
    await db
      .from("worker_source_statuses")
      .select("worker, source, last_run_at, last_ok, last_error, last_counts, last_success_at, consecutive_failures, first_run_at")
      .eq("worker", worker),
    "list source status",
  );
  // View columns are nullable in the generated types; the view only emits
  // finished runs with a source, so these are always present.
  return rows as unknown as SourceStatus[];
}

/** The most recent finished worker-level run (`source` is null), if any; `userId` limits it to one user's runs. */
export async function latestWorkerRun(db: Db, worker: string, userId?: string): Promise<WorkerRun | null> {
  let query = db
    .from("worker_runs")
    .select("started_at, finished_at, ok, counts, error")
    .eq("worker", worker)
    .is("source", null)
    .not("ok", "is", null);
  if (userId) query = query.eq("user_id", userId);
  const res = await query.order("started_at", { ascending: false }).limit(1).maybeSingle();
  if (res.error) unwrap(res, "latest worker run");
  return (res.data as WorkerRun | null) ?? null;
}

/** How long `worker_runs` rows are kept (see {@link pruneRuns}). */
export const RUN_RETENTION = {
  /** A board's discovery runs: Health needs only the latest and the failures since its last success. */
  boardDays: 14,
  /** The skipped titles on a board run: the Search page shows the newest few. */
  sampleDays: 3,
  /** The per-user workers' runs (match, prepare, notify, email tracking); a notify run that sent a digest is kept. */
  userDays: 30,
} as const;

/** The per-user workers whose runs {@link pruneRuns} trims. */
const USER_WORKERS = ["match", "prepare", "track_email"] as const;

/** What {@link pruneRuns} removed. */
export type PruneRunsResult = { boardRuns: number; samples: number; userRuns: number };

/**
 * Trims `worker_runs`, which gains a row per board per discovery run (about 1,200 a day): board runs older than
 * {@link RUN_RETENTION}.boardDays, but only for the boards this run just checked, so a paused board keeps its
 * last run for Health; those boards' samples older than sampleDays; and per-user worker runs older than userDays, except the
 * notify runs that sent a digest (the next digest starts from the last one). Service-role client.
 *
 * @param sources - The board sources this discovery run recorded a run for.
 */
export async function pruneRuns(db: Db, now: Date, sources: string[]): Promise<PruneRunsResult> {
  const before = (days: number) => new Date(now.getTime() - days * 86_400_000).toISOString();
  let boardRuns = 0;
  let samples = 0;
  // A hundred boards at a time keeps each statement small (the first prune has weeks of runs to remove).
  for (let i = 0; i < sources.length; i += 100) {
    const chunk = sources.slice(i, i + 100);
    const runs = await db
      .from("worker_runs")
      .delete({ count: "exact" })
      .eq("worker", "discover")
      .in("source", chunk)
      .lt("started_at", before(RUN_RETENTION.boardDays));
    if (runs.error) unwrap(runs, "prune board runs");
    boardRuns += runs.count ?? 0;
    const cleared = await db
      .from("worker_runs")
      .update({ samples: null }, { count: "exact" })
      .eq("worker", "discover")
      .in("source", chunk)
      .not("samples", "is", null)
      .lt("started_at", before(RUN_RETENTION.sampleDays));
    if (cleared.error) unwrap(cleared, "prune run samples");
    samples += cleared.count ?? 0;
  }
  const users = await db
    .from("worker_runs")
    .delete({ count: "exact" })
    .in("worker", [...USER_WORKERS])
    .lt("started_at", before(RUN_RETENTION.userDays));
  if (users.error) unwrap(users, "prune worker runs");
  const notify = await db
    .from("worker_runs")
    .delete({ count: "exact" })
    .eq("worker", "notify")
    .lt("started_at", before(RUN_RETENTION.userDays))
    .or("counts->sent.is.null,counts->sent.eq.0");
  if (notify.error) unwrap(notify, "prune notify runs");
  return { boardRuns, samples, userRuns: (users.count ?? 0) + (notify.count ?? 0) };
}

/** Samples recorded by a worker's recent source runs, newest first. */
export async function recentSamples(db: Db, worker: string, limit: number): Promise<FilteredSample[]> {
  const rows = unwrap(
    await db
      .from("worker_runs")
      .select("samples")
      .eq("worker", worker)
      .not("samples", "is", null)
      .order("started_at", { ascending: false })
      .limit(100),
    "recent samples",
  );
  return rows.flatMap((r) => (Array.isArray(r.samples) ? (r.samples as FilteredSample[]) : [])).slice(0, limit);
}
