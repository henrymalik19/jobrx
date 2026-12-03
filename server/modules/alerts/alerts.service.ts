// The owner's alerts. A check reads a snapshot, finds what's broken (checks.ts), compares it with what the owner
// was already told (ops_alerts) and emails what's new, still open after 6 hours, or cleared. The notify worker
// runs it every 15 minutes and discover every 6 hours; the daily Vercel cron runs it as the digest, which always
// sends, with the numbers, and still works when Railway doesn't run at all. Service role only.
import type { Db } from "@/server/db/types";
import type { SendEmail } from "@/server/integrations/email/smtp";
import { APPLY_ATS } from "@/server/modules/apply/apply.service";
import { RUNNER_STATUS_KEY, runnerRunning, runnerStatusSchema } from "@/server/modules/apply/runner-status";
import { NOTIFY_HEADER } from "@/server/modules/notifications/digest";
import { getDiscoveryInterval, latestWorkerRun, QUEUE_INTERVAL_MINUTES, staleAfterMs } from "@/server/modules/runs/runs.service";
import { ownerId } from "@/server/modules/users/users.service";
import { onStatementTimeout } from "@/server/core/errors";
import { egressReport } from "@/shared/egress-meter";
import { buildAlertEmail, type HealthNumbers } from "./alert-email";
import {
  CLAUDE_WINDOW_MS,
  egressOutlook,
  findProblems,
  isClaudeApiError,
  planAlerts,
  WATCHED_WORKERS,
  type Snapshot,
  type WaitingApplications,
} from "./checks";
import * as repo from "./alerts.repository";

export { STATEMENT_TIMEOUT_EVENT } from "./alerts.repository";

const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;

/** Approved applications waiting, per person, with their runners. */
async function loadWaiting(db: Db, now: Date): Promise<WaitingApplications[]> {
  const [apps, reports] = await Promise.all([repo.listWaitingApplications(db, APPLY_ATS), repo.listRunnerReports(db, RUNNER_STATUS_KEY)]);
  const byUser = new Map<string, WaitingApplications>();
  for (const a of apps) {
    const approved = a.approved_at ?? now.toISOString();
    const w = byUser.get(a.user_id) ?? { userId: a.user_id, count: 0, oldestApprovedAt: approved, runnersKnown: 0, runnersRunning: 0, lastSeenAt: null };
    w.count++;
    if (approved < w.oldestApprovedAt) w.oldestApprovedAt = approved;
    byUser.set(a.user_id, w);
  }
  for (const r of reports) {
    const w = byUser.get(r.user_id);
    const parsed = runnerStatusSchema.safeParse(r.value);
    if (!w || !parsed.success) continue;
    const s = parsed.data;
    if (now.getTime() - new Date(s.seenAt).getTime() > WEEK_MS) continue;
    w.runnersKnown++;
    if (runnerRunning(s, now)) w.runnersRunning++;
    if (!w.lastSeenAt || s.seenAt > w.lastSeenAt) w.lastSeenAt = s.seenAt;
  }
  return [...byUser.values()];
}

/** Reads everything the checks look at. A part that can't be read is left out (and logged), not fatal. */
export async function loadSnapshot(db: Db, now: Date, log: (line: string) => void = console.log): Promise<Snapshot> {
  const soft = <T>(what: string, p: Promise<T>, fallback: T): Promise<T> =>
    p.catch((err) => {
      log(`[alerts] couldn't read ${what}: ${String((err as Error)?.message ?? err)}`);
      return fallback;
    });
  const discoverInterval = await soft("discover interval", getDiscoveryInterval(db), 240);
  const workers = await Promise.all(
    WATCHED_WORKERS.map(async (name) => {
      const intervalMinutes = name === "discover" ? discoverInterval : QUEUE_INTERVAL_MINUTES;
      const since = new Date(now.getTime() - staleAfterMs(intervalMinutes));
      const [lastRun, latestByUser] = await Promise.all([latestWorkerRun(db, name), repo.latestRunsByUser(db, name, since)]);
      return { name, intervalMinutes, lastRun, latestByUser };
    }),
  );
  const [waiting, recentFailures, failedScores, databaseBytes, egressByDay, timeouts] = await Promise.all([
    soft("waiting applications", loadWaiting(db, now), []),
    soft("failed runs", repo.failedRunsSince(db, new Date(now.getTime() - CLAUDE_WINDOW_MS)), []),
    soft("failed scores", repo.countFailedScores(db, new Date(now.getTime() - DAY_MS)), 0),
    soft("database size", repo.databaseSize(db), null),
    soft("egress", repo.egressByDay(db, new Date(now.getTime() - 30 * DAY_MS).toISOString().slice(0, 10)), []),
    soft("statement timeouts", repo.listEvents(db, repo.STATEMENT_TIMEOUT_EVENT, new Date(now.getTime() - DAY_MS)), []),
  ]);
  return { now, workers, waiting, recentFailures, failedScores, databaseBytes, egressByDay, timeouts };
}

/** The digest's numbers, from a snapshot. */
export function healthNumbers(s: Snapshot): HealthNumbers {
  const { last30, pace } = egressOutlook(s.egressByDay, s.now);
  return {
    workers: s.workers.map((w) => ({ name: w.name, lastRunAt: w.lastRun?.started_at ?? null, ok: w.lastRun?.ok ?? null })),
    databaseBytes: s.databaseBytes,
    egress: { last30, pace },
    failedScores: s.failedScores,
    claudeFailures: s.recentFailures.filter((f) => isClaudeApiError(f.error)).length,
    timeouts: s.timeouts.length,
    waiting: s.waiting.reduce((n, w) => n + w.count, 0),
    runnersRunning: s.waiting.reduce((n, w) => n + w.runnersRunning, 0),
  };
}

/** Where the owner's alerts go: ALERT_EMAIL, else the address the owner signs in with. */
export async function alertRecipient(db: Db, env: Record<string, string | undefined> = process.env): Promise<string | null> {
  if (env.ALERT_EMAIL) return env.ALERT_EMAIL;
  const id = await ownerId(db);
  if (!id) return null;
  const { data, error } = await db.auth.admin.getUserById(id);
  if (error) throw error;
  return data.user?.email ?? null;
}

/** What a check needs. Without `send` it only logs what it found and saves nothing, so a later check sends it. */
export type WatchDeps = {
  db: Db;
  now?: Date;
  send?: SendEmail;
  from?: string;
  /** Who gets it; default {@link alertRecipient}. */
  to?: string | null;
  /** The daily digest: always sends, with the numbers, and prunes old ops rows. */
  digest?: boolean;
  log?: (line: string) => void;
};

/** What a check did. */
export type WatchResult = { problems: string[]; sent: boolean; cleared: number };

/**
 * Runs the checks once and emails the owner what changed (or the digest). The alert state is saved only once
 * the email went out (or when there was nothing to send), so a failed send is tried again next time.
 */
export async function runWatch(deps: WatchDeps): Promise<WatchResult> {
  const { db, now = new Date(), log = console.log } = deps;
  const snapshot = await loadSnapshot(db, now, log);
  const problems = findProblems(snapshot);
  for (const p of problems) log(`[alerts] ${p.key}: ${p.summary}`);
  const plan = planAlerts(problems, await repo.listAlerts(db), now);
  const result: WatchResult = { problems: problems.map((p) => p.key), sent: false, cleared: plan.cleared.length };

  if (!deps.send) {
    log("[alerts] nothing set up to send alerts (RESEND_API_KEY); not saved");
    return result;
  }
  const email = buildAlertEmail(plan, now, deps.digest ? healthNumbers(snapshot) : undefined);
  if (email) {
    const to = deps.to === undefined ? await alertRecipient(db) : deps.to;
    if (!to || !deps.from) {
      log("[alerts] no address to send alerts to or from; not saved");
      return result;
    }
    await deps.send({ from: deps.from, to, ...email, headers: { [NOTIFY_HEADER]: "alert" } });
    result.sent = true;
    log(`[alerts] sent "${email.subject}"`);
  }
  await repo.saveAlerts(db, plan.rows);
  if (deps.digest) await repo.pruneOps(db, now);
  return result;
}

/**
 * Like {@link runWatch}, but never throws: a broken check is logged, and never fails the worker that runs it.
 */
export async function watchSafely(deps: WatchDeps): Promise<WatchResult | null> {
  try {
    return await runWatch(deps);
  } catch (err) {
    (deps.log ?? console.error)(`[alerts] check failed: ${String((err as Error)?.message ?? err)}`);
    return null;
  }
}

/**
 * Saves each query the statement timeout cancels as an event (just the operation's name), so the checks see
 * timeouts that the web app's short-lived logs would lose. `schedule` runs the save after the response on Vercel.
 */
export function recordStatementTimeouts(db: Db | (() => Db), schedule: (task: () => Promise<void>) => void = (task) => void task()): void {
  onStatementTimeout((operation) => {
    schedule(async () => {
      try {
        await repo.insertEvent(typeof db === "function" ? db() : db, repo.STATEMENT_TIMEOUT_EVENT, operation);
      } catch {
        // Losing one timeout record is fine.
      }
    });
  });
}

/** Adds what this process downloaded from Supabase since the last call to today's egress (and logs the biggest). */
export async function recordEgress(db: Db, source: string, log: (line: string) => void = console.log): Promise<void> {
  const report = egressReport();
  for (const line of report.lines) log(line);
  if (!report.requests) return;
  await repo.addEgress(db, source, report.bytes, report.requests).catch((err) => log(`[egress] not saved: ${String((err as Error)?.message ?? err)}`));
}
