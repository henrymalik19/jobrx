// The owner's alert email (a problem opened, is still open, or cleared) and the daily health digest (the same,
// plus the numbers behind the checks). Pure: alerts.service sends what this builds.
import { escapeHtml, EMAIL_COLORS, paragraph, renderEmail } from "@/server/integrations/email/layout";
import { formatMinutes } from "@/server/modules/runs/run-health";
import type { AlertPlan, AlertState } from "./checks";

/** The numbers the digest shows. */
export type HealthNumbers = {
  workers: { name: string; lastRunAt: string | null; ok: boolean | null }[];
  databaseBytes: number | null;
  egress: { last30: number; pace: number };
  failedScores: number;
  claudeFailures: number;
  timeouts: number;
  waiting: number;
  runnersRunning: number;
};

/** An email ready to send (from and to are added by the sender). */
export type AlertEmail = { subject: string; text: string; html: string };

const HEALTH_URL = "https://jobrx.ai/admin/health";

const ago = (iso: string, now: Date) => formatMinutes(Math.max(0, Math.round((now.getTime() - new Date(iso).getTime()) / 60_000)));
const mb = (bytes: number) => `${Math.round(bytes / 1e6)} MB`;
const gb = (bytes: number) => `${(bytes / 1e9).toFixed(2)} GB`;

function list(items: string[]): string {
  const li = items.map((i) => `<li style="margin:0 0 8px">${escapeHtml(i)}</li>`).join("");
  return `<ul style="font-size:15px;line-height:22px;margin:0 0 16px;padding-left:20px;color:${EMAIL_COLORS.body}">${li}</ul>`;
}

const heading = (text: string) => `<p style="font-size:13px;font-weight:600;letter-spacing:.04em;text-transform:uppercase;margin:20px 0 8px;color:${EMAIL_COLORS.muted}">${escapeHtml(text)}</p>`;

/** The lines of the numbers section. */
export function numberLines(n: HealthNumbers, now: Date): string[] {
  const workers = n.workers.map((w) => `${w.name}: ${w.lastRunAt ? `${ago(w.lastRunAt, now)} ago, ${w.ok === false ? "failed" : "ok"}` : "never ran"}`).join(" · ");
  return [
    `Workers: ${workers}`,
    `Database: ${n.databaseBytes == null ? "unknown" : mb(n.databaseBytes)} of 500 MB`,
    `Worker egress: ${gb(n.egress.last30)} in 30 days, on pace for ${gb(n.egress.pace)} a month (5 GB plan, web and runners not counted)`,
    `Claude: ${n.claudeFailures} run${n.claudeFailures === 1 ? "" : "s"} failed on API errors in 2h, ${n.failedScores} job${n.failedScores === 1 ? "" : "s"} failed to score in a day`,
    `Statement timeouts in a day: ${n.timeouts}`,
    `Approved applications waiting for a runner: ${n.waiting} (${n.runnersRunning} runner${n.runnersRunning === 1 ? "" : "s"} running)`,
  ];
}

/**
 * The email for a check: what's new or still open (since when), what cleared, and for the digest every open
 * problem and the numbers. Null when there's nothing to say and it isn't the digest.
 */
export function buildAlertEmail(plan: AlertPlan, now: Date, digest?: HealthNumbers): AlertEmail | null {
  const { toSend, cleared, open } = plan;
  if (!digest && !toSend.length && !cleared.length) return null;

  const opened = toSend.filter((p) => p.isNew);
  const still = digest ? open.filter((p) => !opened.some((o) => o.key === p.key)) : toSend.filter((p) => !p.isNew);
  const clearedLine = (c: AlertState) => `${c.summary} (open ${ago(c.opened_at, now)})`;

  let subject: string;
  if (digest) subject = open.length ? `Jobrx health: ${open.length} problem${open.length === 1 ? "" : "s"}` : "Jobrx health: all clear";
  else if (opened.length) subject = `Jobrx alert: ${opened[0].summary}`;
  else if (still.length) subject = `Jobrx alert: still broken: ${still[0].summary}`;
  else subject = `Jobrx: resolved: ${cleared[0].summary}`;
  subject = subject.length > 120 ? `${subject.slice(0, 117)}…` : subject;

  const sections: { title: string; lines: string[] }[] = [
    { title: "New", lines: opened.map((p) => p.summary) },
    { title: digest ? "Still open" : "Still broken", lines: still.map((p) => `${p.summary} (since ${ago(p.since, now)} ago)`) },
    { title: "Resolved", lines: cleared.map(clearedLine) },
  ].filter((s) => s.lines.length);
  if (digest) sections.push({ title: "Numbers", lines: numberLines(digest, now) });

  const intro = digest
    ? open.length
      ? "Today's check found problems."
      : "Nothing is broken."
    : "Jobrx's check found a change. You get at most one email per problem every 6 hours, and one when it clears.";
  const body = paragraph(intro) + sections.map((s) => heading(s.title) + list(s.lines)).join("");
  const html = renderEmail({
    title: subject,
    preview: sections[0]?.lines[0] ?? intro,
    heading: digest ? "Daily health" : "Something changed",
    body,
    button: { label: "Open Health", href: HEALTH_URL },
  });
  const text = [intro, "", ...sections.flatMap((s) => [`${s.title}:`, ...s.lines.map((l) => `- ${l}`), ""]), HEALTH_URL].join("\n");
  return { subject, text, html };
}
