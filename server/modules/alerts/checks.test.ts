import { describe, expect, it } from "vitest";
import { egressOutlook, findProblems, isClaudeApiError, planAlerts, RESEND_MS, type AlertState, type Snapshot, type WorkerRuns } from "./checks";

const now = new Date("2026-12-03T12:00:00Z");
const minutesAgo = (m: number) => new Date(now.getTime() - m * 60_000).toISOString();
const run = (m: number, ok = true, error: string | null = null) => ({ started_at: minutesAgo(m), finished_at: minutesAgo(m - 1), ok, counts: null, error });

const healthyWorker = (name: string, intervalMinutes = 15): WorkerRuns => ({
  name,
  intervalMinutes,
  lastRun: run(5),
  latestByUser: [{ ...run(5), user_id: "u1" }],
});

const healthy = (): Snapshot => ({
  now,
  workers: [healthyWorker("discover", 360), healthyWorker("match"), healthyWorker("prepare"), healthyWorker("track_email"), healthyWorker("notify")],
  waiting: [],
  recentFailures: [],
  failedScores: 0,
  databaseBytes: 93e6,
  egressByDay: [{ day: "2026-12-02", bytes: 50e6 }],
  timeouts: [],
});

const keys = (s: Snapshot) => findProblems(s).map((p) => p.key);

describe("findProblems", () => {
  it("finds nothing when everything is fine", () => {
    expect(findProblems(healthy())).toEqual([]);
  });

  it("flags a cron that never ran, stopped running, or failed for someone", () => {
    const s = healthy();
    s.workers[1] = { ...healthyWorker("match"), lastRun: null, latestByUser: [] };
    // Prepare runs every 15 minutes: stale after 2 × 15 + 30 = 60 minutes.
    s.workers[2] = { ...healthyWorker("prepare"), lastRun: run(61), latestByUser: [] };
    s.workers[4] = { ...healthyWorker("notify"), latestByUser: [{ ...run(5), user_id: "u1" }, { ...run(6, false, "Resend 403: domain not verified"), user_id: "u2" }] };
    const problems = findProblems(s);
    expect(problems.map((p) => p.key)).toEqual(["cron:match", "cron:prepare", "cron:notify"]);
    expect(problems[0].summary).toContain("never run");
    expect(problems[1].summary).toContain("hasn't run in 1h");
    expect(problems[2].summary).toContain("Resend 403");
  });

  it("gives discover its own, longer interval", () => {
    const s = healthy();
    s.workers[0] = { ...healthyWorker("discover", 360), lastRun: run(600) };
    expect(keys(s)).toEqual([]);
    s.workers[0] = { ...healthyWorker("discover", 360), lastRun: run(751) };
    expect(keys(s)).toEqual(["cron:discover"]);
  });

  it("flags approved applications waiting with every runner offline", () => {
    const base = { userId: "u1", count: 2, oldestApprovedAt: minutesAgo(45), runnersKnown: 1, runnersRunning: 0, lastSeenAt: minutesAgo(120) };
    expect(keys({ ...healthy(), waiting: [base] })).toEqual(["runners:u1"]);
    // Not yet 30 minutes, a runner running, or no runner ever: not a problem.
    expect(keys({ ...healthy(), waiting: [{ ...base, oldestApprovedAt: minutesAgo(10) }] })).toEqual([]);
    expect(keys({ ...healthy(), waiting: [{ ...base, runnersRunning: 1 }] })).toEqual([]);
    expect(keys({ ...healthy(), waiting: [{ ...base, runnersKnown: 0 }] })).toEqual([]);
  });

  it("flags repeated Claude API errors, not other failures", () => {
    const overloaded = { worker: "match", error: '529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}', started_at: minutesAgo(10) };
    const db = { worker: "prepare", error: "list jobs: canceling statement due to statement timeout", started_at: minutesAgo(20) };
    expect(keys({ ...healthy(), recentFailures: [overloaded, db] })).toEqual([]);
    expect(keys({ ...healthy(), recentFailures: [overloaded, { ...overloaded, worker: "prepare" }] })).toEqual(["claude:api"]);
    expect(keys({ ...healthy(), failedScores: 10 })).toEqual(["claude:scores"]);
  });

  it("flags the database nearing 500 MB and egress on pace past 3.5 GB", () => {
    expect(keys({ ...healthy(), databaseBytes: 400e6 })).toEqual(["supabase:db_size"]);
    expect(keys({ ...healthy(), databaseBytes: null })).toEqual([]);
    // 130 MB a day for the last week is on pace for 3.9 GB a month.
    const week = Array.from({ length: 7 }, (_, i) => ({ day: new Date(now.getTime() - i * 86_400_000).toISOString().slice(0, 10), bytes: 130e6 }));
    expect(keys({ ...healthy(), egressByDay: week })).toEqual(["supabase:egress"]);
  });

  it("flags statement timeouts at three separate times in a day; a burst from one page counts once", () => {
    const t = { detail: "list companies", created_at: minutesAgo(30) };
    // One page's four parallel reads, all cancelled in the same stall.
    expect(keys({ ...healthy(), timeouts: [t, t, t, t] })).toEqual([]);
    const problems = findProblems({ ...healthy(), timeouts: [t, t, { detail: "list runs", created_at: minutesAgo(5) }, { detail: "list runs", created_at: minutesAgo(90) }] });
    expect(problems.map((p) => p.key)).toEqual(["db:timeouts"]);
    expect(problems[0].summary).toContain("4 queries hit the statement timeout in the last day, at 3 separate times (list companies, list runs)");
  });
});

describe("isClaudeApiError", () => {
  it("recognizes the SDK's errors", () => {
    expect(isClaudeApiError('401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}')).toBe(true);
    expect(isClaudeApiError("400 Your credit balance is too low to access the Anthropic API.")).toBe(true);
    expect(isClaudeApiError("Connection error.")).toBe(true);
    expect(isClaudeApiError("finish run: violates foreign key")).toBe(false);
    expect(isClaudeApiError(null)).toBe(false);
  });
});

describe("egressOutlook", () => {
  it("sums 30 days and projects the last week", () => {
    const days = [
      { day: "2026-12-03", bytes: 70e6 },
      { day: "2026-11-20", bytes: 1e9 },
      { day: "2026-10-01", bytes: 9e9 },
    ];
    const o = egressOutlook(days, now);
    expect(o.last30).toBe(1.07e9);
    expect(o.pace).toBeCloseTo((70e6 / 7) * 30);
    expect(o.projected).toBe(1.07e9);
  });
});

describe("planAlerts", () => {
  const p = { key: "cron:match", summary: "The match worker has never run." };
  const state = (over: Partial<AlertState>): AlertState => ({ key: p.key, summary: p.summary, opened_at: minutesAgo(60), last_sent_at: minutesAgo(60), cleared_at: null, ...over });

  it("sends a new problem and saves it as sent", () => {
    const plan = planAlerts([p], [], now);
    expect(plan.toSend).toEqual([{ ...p, since: now.toISOString(), isNew: true }]);
    expect(plan.rows).toEqual([{ ...p, opened_at: now.toISOString(), last_sent_at: now.toISOString(), cleared_at: null }]);
  });

  it("sends an open problem again only after 6 hours", () => {
    expect(planAlerts([p], [state({})], now).toSend).toEqual([]);
    const later = planAlerts([p], [state({ last_sent_at: new Date(now.getTime() - RESEND_MS).toISOString() })], now);
    expect(later.toSend).toEqual([{ ...p, since: minutesAgo(60), isNew: false }]);
  });

  it("reports a cleared problem once, if the owner heard about it", () => {
    const plan = planAlerts([], [state({})], now);
    expect(plan.cleared.map((c) => c.key)).toEqual([p.key]);
    expect(plan.rows[0].cleared_at).toBe(now.toISOString());
    // Already cleared: nothing more.
    expect(planAlerts([], [state({ cleared_at: minutesAgo(10) })], now)).toMatchObject({ cleared: [], rows: [] });
    // Never sent (no sender then): cleared quietly.
    expect(planAlerts([], [state({ last_sent_at: null })], now).cleared).toEqual([]);
  });

  it("holds a problem that comes back within 6 hours of the last email", () => {
    const plan = planAlerts([p], [state({ cleared_at: minutesAgo(30) })], now);
    expect(plan.toSend).toEqual([]);
    expect(plan.rows[0]).toMatchObject({ opened_at: now.toISOString(), cleared_at: null, last_sent_at: minutesAgo(60) });
  });
});
