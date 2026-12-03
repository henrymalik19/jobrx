import type { Db } from "@/server/db/types";
import { z } from "zod";
import { listCompanies, type FollowedCompany } from "@/server/modules/companies/companies.service";
import { getSetting } from "@/server/modules/settings/settings.service";
import {
  boardSource,
  DEFAULT_INTERVAL_MINUTES,
  INTERVAL_SETTING_KEY,
  sourceProblem,
  workerProblem,
  type SourceStatus,
  QUEUE_INTERVAL_MINUTES,
  WORKERS,
  type WorkerRun,
} from "./run-health";
import { latestWorkerRun, listSourceStatus } from "./runs.repository";

export {
  failInterruptedRuns,
  finishRun,
  latestWorkerRun,
  listSourceStatus,
  pruneRuns,
  recentSamples,
  RUN_RETENTION,
  startRun,
  type FilteredSample,
  type PruneRunsResult,
  type RunResult,
} from "./runs.repository";
export * from "./run-health";

/** A company with its board's latest discovery status. */
export type BoardHealth = FollowedCompany & { status: SourceStatus | undefined; problem: string | null };

/** Everything the Health and Companies pages show about discovery. */
export type DiscoveryHealth = {
  boards: BoardHealth[];
  worker: WorkerRun | null;
  /** Problem with the schedule itself; only reported once there are boards to check. */
  workerProblem: string | null;
  /** Minutes between scheduled runs (`settings.discover_interval_minutes`). */
  intervalMinutes: number;
};

/**
 * Minutes between discovery runs, from settings. This mirrors the Railway cron
 * schedule (Railway is what actually runs it), so update both together.
 */
export async function getDiscoveryInterval(db: Db): Promise<number> {
  const value = await getSetting(db, INTERVAL_SETTING_KEY);
  const parsed = z.number().int().positive().safeParse(value);
  return parsed.success ? parsed.data : DEFAULT_INTERVAL_MINUTES;
}

/**
 * Loads every company the user follows with its board status and the
 * worker's last run. Paused companies never report a problem.
 */
export async function loadDiscoveryHealth(db: Db, userId: string, now: Date): Promise<DiscoveryHealth> {
  const [companies, statuses, worker, intervalMinutes] = await Promise.all([
    listCompanies(db, userId),
    listSourceStatus(db, "discover"),
    latestWorkerRun(db, "discover"),
    getDiscoveryInterval(db),
  ]);
  const bySource = new Map(statuses.map((s) => [s.source, s]));
  const boards = companies.map((c) => {
    const status = c.board_token ? bySource.get(boardSource(c.ats, c.board_token)) : undefined;
    return { ...c, status, problem: c.active ? sourceProblem(status, now, intervalMinutes) : null };
  });
  const hasActiveBoards = boards.some((b) => b.active && b.ats !== "other");
  return {
    boards,
    worker,
    workerProblem: hasActiveBoards ? workerProblem(worker, now, intervalMinutes) : null,
    intervalMinutes,
  };
}

/** One worker service on the Health page: its schedule, last run and any problem. */
export type WorkerHealth = {
  name: string;
  does: string;
  intervalMinutes: number;
  lastRun: WorkerRun | null;
  problem: string | null;
};

/**
 * Every worker service with its latest run (the user's own, for per-user
 * workers) and a problem if it failed or is late.
 */
export async function loadWorkerHealth(db: Db, userId: string, now: Date): Promise<WorkerHealth[]> {
  const discoverInterval = await getDiscoveryInterval(db);
  return Promise.all(
    WORKERS.map(async (w) => {
      const lastRun = await latestWorkerRun(db, w.name, w.perUser ? userId : undefined);
      const intervalMinutes = w.name === "discover" ? discoverInterval : QUEUE_INTERVAL_MINUTES;
      return { name: w.name, does: w.does, intervalMinutes, lastRun, problem: workerProblem(lastRun, now, intervalMinutes) };
    }),
  );
}

/** The most recent finished discovery run, if any. */
export async function latestDiscoveryRun(db: Db): Promise<WorkerRun | null> {
  return latestWorkerRun(db, "discover");
}
