import { describe, expect, it } from "vitest";
import { buildAlertEmail, type HealthNumbers } from "./alert-email";
import { planAlerts, type AlertState } from "./checks";
import { cronAuthorized } from "./cron-auth";

const now = new Date("2026-12-03T12:00:00Z");
const p = { key: "cron:match", summary: "The match worker has never run." };
const cleared: AlertState = { key: "db:timeouts", summary: "3 queries hit the statement timeout", opened_at: "2026-12-03T09:00:00Z", last_sent_at: "2026-12-03T09:00:00Z", cleared_at: null };
const numbers: HealthNumbers = {
  workers: [{ name: "match", lastRunAt: "2026-12-03T11:55:00Z", ok: true }],
  databaseBytes: 93e6,
  egress: { last30: 1.2e9, pace: 1.5e9 },
  failedScores: 1,
  claudeFailures: 0,
  timeouts: 0,
  waiting: 2,
  runnersRunning: 1,
};

describe("buildAlertEmail", () => {
  it("says nothing when nothing changed", () => {
    expect(buildAlertEmail(planAlerts([], [], now), now)).toBeNull();
  });

  it("names a new problem in the subject and lists what cleared", () => {
    const email = buildAlertEmail(planAlerts([p], [cleared], now), now)!;
    expect(email.subject).toBe("Jobrx alert: The match worker has never run.");
    expect(email.text).toContain("New:\n- The match worker has never run.");
    expect(email.text).toContain("Resolved:\n- 3 queries hit the statement timeout (open 3h)");
    expect(email.html).toContain("https://jobrx.ai/admin/health");
  });

  it("reports a clear alone as resolved", () => {
    expect(buildAlertEmail(planAlerts([], [cleared], now), now)!.subject).toBe("Jobrx: resolved: 3 queries hit the statement timeout");
  });

  it("always sends the digest, with the numbers and every open problem", () => {
    const quiet = buildAlertEmail(planAlerts([], [], now), now, numbers)!;
    expect(quiet.subject).toBe("Jobrx health: all clear");
    expect(quiet.text).toContain("Database: 93 MB of 500 MB");
    expect(quiet.text).toContain("match: 5m ago, ok");
    const open: AlertState = { ...cleared, key: p.key, summary: p.summary };
    const digest = buildAlertEmail(planAlerts([p], [open], now), now, numbers)!;
    expect(digest.subject).toBe("Jobrx health: 1 problem");
    expect(digest.text).toContain("Still open:\n- The match worker has never run. (since 3h ago)");
  });

  it("escapes what goes into the HTML", () => {
    const email = buildAlertEmail(planAlerts([{ key: "x", summary: "<script>" }], [], now), now)!;
    expect(email.html).not.toContain("<script>");
    expect(email.html).toContain("&lt;script&gt;");
  });
});

describe("cronAuthorized", () => {
  it("accepts only the exact bearer secret", () => {
    const secret = "s3cret-s3cret-s3cret";
    expect(cronAuthorized(`Bearer ${secret}`, secret)).toBe(true);
    expect(cronAuthorized(`Bearer ${secret}x`, secret)).toBe(false);
    expect(cronAuthorized("Bearer nope", secret)).toBe(false);
    expect(cronAuthorized(null, secret)).toBe(false);
  });
});
