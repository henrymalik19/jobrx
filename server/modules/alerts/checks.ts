// The owner's alerts: what counts as broken, decided from a snapshot of the database (alerts.service reads it).
// Pure, so the rules are tested without a database. Each problem has a stable key, so the same problem found
// again is the same alert, and an alert whose key stops showing up has cleared.
import { formatMinutes, staleAfterMs, type WorkerRun } from "@/server/modules/runs/run-health";

/** One thing that's broken, as the owner reads it. */
export type Problem = { key: string; summary: string };

/** A worker's runs in its stale window (`staleAfterMs`), the newest first; per-user workers have one per user. */
export type WorkerRuns = {
  name: string;
  intervalMinutes: number;
  /** The newest finished run at all, from any user (null when it never ran). */
  lastRun: WorkerRun | null;
  /** The newest finished run of each user, within the stale window. */
  latestByUser: (WorkerRun & { user_id: string | null })[];
};

/** A person with approved applications no runner has started, and their runners. */
export type WaitingApplications = {
  userId: string;
  count: number;
  /** When the oldest of them was approved. */
  oldestApprovedAt: string;
  /** Runners seen in the last week, and how many are running now. */
  runnersKnown: number;
  runnersRunning: number;
  /** When a runner last reported. */
  lastSeenAt: string | null;
};

/** Everything the checks look at. */
export type Snapshot = {
  now: Date;
  workers: WorkerRuns[];
  waiting: WaitingApplications[];
  /** Failed worker-level runs in the last {@link CLAUDE_WINDOW_MS}. */
  recentFailures: { worker: string; error: string | null; started_at: string }[];
  /** Matches that failed to score in the last day. */
  failedScores: number;
  /** The database's size in bytes; null when it couldn't be read. */
  databaseBytes: number | null;
  /** What the workers downloaded from Supabase per UTC day, the last 30 days. */
  egressByDay: { day: string; bytes: number }[];
  /** Queries cancelled by the statement timeout in the last day. */
  timeouts: { detail: string | null; created_at: string }[];
};

/** Workers the checks watch; their stale window is two missed runs plus 30 minutes. */
export const WATCHED_WORKERS = ["discover", "match", "prepare", "track_email", "notify"] as const;
/** Approved applications waiting this long with no runner running is a problem. */
export const WAITING_MS = 30 * 60_000;
/** How far back Claude API failures count, and how many make a problem. */
export const CLAUDE_WINDOW_MS = 2 * 60 * 60_000;
export const CLAUDE_FAILURES = 2;
/** Jobs that failed to score in a day before it's a problem (one bad posting isn't). */
export const FAILED_SCORES = 10;
/** Supabase Free plan: 500 MB of database, 5 GB of egress a month. */
export const DB_LIMIT_BYTES = 500 * 1e6;
export const EGRESS_LIMIT_BYTES = 5 * 1e9;
/** Warn at this share of the database limit. */
export const DB_WARN_SHARE = 0.8;
/**
 * Warn when the workers' egress (the last 30 days, or the last 7 days' pace over 30) passes this share: only the
 * workers are counted, and the web app and runners use some of the 5 GB too.
 */
export const EGRESS_WARN_SHARE = 0.7;
/** Separate stalls (see {@link timeoutStalls}) in a day before statement timeouts are a problem. */
export const TIMEOUTS = 3;

/**
 * How many separate stalls the timeouts were: ones within a minute of each other count once. A page's parallel
 * reads all time out together when the database stalls, which is one blip, not several slow queries.
 */
export function timeoutStalls(timeouts: { created_at: string }[]): number {
  const times = timeouts.map((t) => new Date(t.created_at).getTime()).sort((a, b) => a - b);
  return times.filter((t, i) => i === 0 || t - times[i - 1] > 60_000).length;
}

/**
 * Whether a run's error came from the Claude API (the SDK's error types, a refused or exhausted account, or no
 * connection to it), not from the database or our own code.
 */
export function isClaudeApiError(error: string | null): boolean {
  if (!error) return false;
  return /authentication_error|permission_error|rate_limit_error|overloaded_error|billing_error|credit balance|"type":"api_error"|anthropic|Connection error\.|Request timed out\./i.test(error);
}

const mb = (bytes: number) => `${Math.round(bytes / 1e6)} MB`;
const gb = (bytes: number) => `${(bytes / 1e9).toFixed(2)} GB`;
const ago = (iso: string, now: Date) => formatMinutes(Math.max(0, Math.round((now.getTime() - new Date(iso).getTime()) / 60_000)));

/** A worker's problem: it never ran, hasn't run in its stale window, or someone's latest run failed. */
function workerProblems(w: WorkerRuns, now: Date): Problem[] {
  const key = `cron:${w.name}`;
  const stale = staleAfterMs(w.intervalMinutes);
  if (!w.lastRun) return [{ key, summary: `The ${w.name} worker has never run.` }];
  if (now.getTime() - new Date(w.lastRun.started_at).getTime() > stale) {
    return [{ key, summary: `The ${w.name} worker hasn't run in ${ago(w.lastRun.started_at, now)} (it runs every ${formatMinutes(w.intervalMinutes)}).` }];
  }
  const failed = w.latestByUser.filter((r) => r.ok === false);
  if (!failed.length) return [];
  const error = failed[0].error ?? "unknown error";
  const who = failed.length > 1 ? ` for ${failed.length} people` : "";
  return [{ key, summary: `The ${w.name} worker's last run failed${who}: ${error.slice(0, 300)}` }];
}

/** Everything broken in the snapshot, in a stable order. */
export function findProblems(s: Snapshot): Problem[] {
  const { now } = s;
  const problems: Problem[] = s.workers.flatMap((w) => workerProblems(w, now));

  for (const w of s.waiting) {
    const waited = now.getTime() - new Date(w.oldestApprovedAt).getTime();
    // Someone with no runner on record doesn't use one; a running runner (even paused) isn't offline.
    if (w.count === 0 || w.runnersKnown === 0 || w.runnersRunning > 0 || waited < WAITING_MS) continue;
    const seen = w.lastSeenAt ? `a runner was last seen ${ago(w.lastSeenAt, now)} ago` : "no runner has reported";
    problems.push({
      key: `runners:${w.userId}`,
      summary: `${w.count} approved application${w.count === 1 ? "" : "s"} waiting ${ago(w.oldestApprovedAt, now)} with every runner offline (${seen}; user ${w.userId}).`,
    });
  }

  const claude = s.recentFailures.filter((f) => isClaudeApiError(f.error));
  if (claude.length >= CLAUDE_FAILURES) {
    const workers = [...new Set(claude.map((f) => f.worker))].join(", ");
    problems.push({ key: "claude:api", summary: `${claude.length} runs failed on Claude API errors in the last 2h (${workers}): ${(claude[0].error ?? "").slice(0, 300)}` });
  }
  if (s.failedScores >= FAILED_SCORES) {
    problems.push({ key: "claude:scores", summary: `${s.failedScores} jobs failed to score in the last day (refused, cut off or unparseable output).` });
  }

  if (s.databaseBytes != null && s.databaseBytes >= DB_LIMIT_BYTES * DB_WARN_SHARE) {
    problems.push({ key: "supabase:db_size", summary: `The database is ${mb(s.databaseBytes)} of the Free plan's ${mb(DB_LIMIT_BYTES)}.` });
  }
  const egress = egressOutlook(s.egressByDay, now);
  if (egress.projected >= EGRESS_LIMIT_BYTES * EGRESS_WARN_SHARE) {
    problems.push({
      key: "supabase:egress",
      summary: `Workers downloaded ${gb(egress.last30)} from Supabase in 30 days and are on pace for ${gb(egress.pace)} a month (the Free plan allows ${gb(EGRESS_LIMIT_BYTES)} in all).`,
    });
  }

  const stalls = timeoutStalls(s.timeouts);
  if (stalls >= TIMEOUTS) {
    const ops = [...new Set(s.timeouts.map((t) => t.detail ?? "unknown"))].slice(0, 5).join(", ");
    problems.push({ key: "db:timeouts", summary: `${s.timeouts.length} queries hit the statement timeout in the last day, at ${stalls} separate times (${ops}).` });
  }
  return problems;
}

/** The workers' egress: the last 30 days, the last 7 days' pace over 30, and the larger of the two. */
export function egressOutlook(days: { day: string; bytes: number }[], now: Date): { last30: number; pace: number; projected: number } {
  const dayMs = 86_400_000;
  const since = (n: number) => new Date(now.getTime() - n * dayMs).toISOString().slice(0, 10);
  const sum = (from: string) => days.filter((d) => d.day > from).reduce((t, d) => t + d.bytes, 0);
  const last30 = sum(since(30));
  const pace = (sum(since(7)) / 7) * 30;
  return { last30, pace, projected: Math.max(last30, pace) };
}

/** What the owner was told about one problem (an `ops_alerts` row). */
export type AlertState = { key: string; summary: string; opened_at: string; last_sent_at: string | null; cleared_at: string | null };

/** Problems are emailed about at most this often each. */
export const RESEND_MS = 6 * 60 * 60_000;

/** What to email and what to save after a check. */
export type AlertPlan = {
  /** Problems the owner hasn't been told about in {@link RESEND_MS} (new, reopened, or still open). */
  toSend: (Problem & { since: string; isNew: boolean })[];
  /** Problems that cleared, which the owner had been told about. */
  cleared: AlertState[];
  /** Every open problem, with when it opened. */
  open: (Problem & { since: string })[];
  /** Rows to save (`last_sent_at` set as if the email goes out). */
  rows: AlertState[];
};

/**
 * Compares this check's problems with what was saved: a new problem opens, an open one is sent again once
 * {@link RESEND_MS} have passed since the last email about it, and one that's gone clears (and is reported once,
 * if the owner heard about it). A problem that comes back within 6 hours of the last email waits out the rest.
 */
export function planAlerts(problems: Problem[], saved: AlertState[], now: Date): AlertPlan {
  const at = now.toISOString();
  const byKey = new Map(saved.map((s) => [s.key, s]));
  const due = (s: AlertState | undefined) => !s?.last_sent_at || now.getTime() - new Date(s.last_sent_at).getTime() >= RESEND_MS;
  const plan: AlertPlan = { toSend: [], cleared: [], open: [], rows: [] };

  for (const p of problems) {
    const prev = byKey.get(p.key);
    const wasOpen = !!prev && !prev.cleared_at;
    const since = wasOpen ? prev.opened_at : at;
    plan.open.push({ ...p, since });
    const send = due(prev);
    if (send) plan.toSend.push({ ...p, since, isNew: !wasOpen });
    plan.rows.push({ key: p.key, summary: p.summary, opened_at: since, last_sent_at: send ? at : (prev?.last_sent_at ?? null), cleared_at: null });
  }
  const found = new Set(problems.map((p) => p.key));
  for (const s of saved) {
    if (s.cleared_at || found.has(s.key)) continue;
    if (s.last_sent_at) plan.cleared.push(s);
    plan.rows.push({ ...s, cleared_at: at });
  }
  return plan;
}
