// Results: what happened to the applications you sent, broken down by what might explain it (how old the
// posting was when you applied, where it was posted, its match score, which resume went with it).
import type { Db } from "@/server/db/types";
import { unwrap } from "@/server/core/errors";
import type { AppStatus } from "./application-status";

/** Statuses of an application that was sent. */
export const SENT_STATUSES: readonly AppStatus[] = ["submitted", "confirmed", "no_reply", "rejected", "responded", "interviewing", "offer"];

/** Below this many replies in all, differences between groups are luck. */
export const REPLIES_TO_COMPARE = 5;

/** One sent application, as Results counts it. */
export type SentApp = {
  id: string;
  title: string;
  company: string;
  status: string;
  source: string;
  score: number | null;
  sentAt: string;
  /** When the job was posted (the board's date, else when Jobrx first saw it); null when unknown. */
  postedAt: string | null;
  /** It ever reached Heard back, Interviewing or Offer. */
  heard: boolean;
  rejected: boolean;
  /** The apply runner sent it (else you did). */
  byRunner: boolean;
  /** Jobrx made a resume for it (else your LinkedIn resume, or one you attached). */
  tailored: boolean;
};

/** A group in a breakdown. */
export type ResultRow = { label: string; sent: number; heard: number; rejected: number; apps: SentApp[] };

/** Results, worked out. */
export type Results = {
  sent: number;
  heard: number;
  rejected: number;
  waiting: number;
  /** Waiting ones already moved to No reply (a month without an answer). */
  noReply: number;
  byRunner: number;
  /** Sent to postings over two weeks old. */
  old: number;
  byAge: ResultRow[];
  bySource: ResultRow[];
  byScore: ResultRow[];
  byResume: ResultRow[];
};

const DAY = 86_400_000;

/** Days from posting to sending, or null when the posting date is unknown. */
export function ageWhenSent(app: Pick<SentApp, "sentAt" | "postedAt">): number | null {
  return app.postedAt ? Math.max(0, (Date.parse(app.sentAt) - Date.parse(app.postedAt)) / DAY) : null;
}

const SOURCE_LABEL: Record<string, string> = { linkedin: "LinkedIn", greenhouse: "Greenhouse", ashby: "Ashby", lever: "Lever", paraform: "Paraform" };

function group(apps: SentApp[], keyOf: (a: SentApp) => string, order: string[]): ResultRow[] {
  const rows = new Map<string, SentApp[]>();
  for (const a of apps) {
    const k = keyOf(a);
    rows.set(k, [...(rows.get(k) ?? []), a]);
  }
  const rank = (label: string) => (order.includes(label) ? order.indexOf(label) : order.length);
  return [...rows]
    .map(([label, list]) => ({ label, sent: list.length, heard: list.filter((a) => a.heard).length, rejected: list.filter((a) => !a.heard && a.rejected).length, apps: list }))
    .sort((a, b) => rank(a.label) - rank(b.label) || b.sent - a.sent);
}

const ageLabel = (a: SentApp) => {
  const days = ageWhenSent(a);
  if (days == null) return "Date unknown";
  return days <= 3 ? "0–3 days" : days <= 7 ? "4–7 days" : days <= 14 ? "8–14 days" : "Over 14 days";
};
const scoreLabel = (a: SentApp) =>
  a.score == null ? "No score" : a.score >= 80 ? "80 and up" : a.score >= 70 ? "70–79" : a.score >= 60 ? "60–69" : "Under 60";

/** Works out Results from the sent applications. One that heard back counts as heard back even if a rejection came later. */
export function summarize(apps: SentApp[]): Results {
  const heard = apps.filter((a) => a.heard).length;
  const rejected = apps.filter((a) => !a.heard && a.rejected).length;
  return {
    sent: apps.length,
    heard,
    rejected,
    waiting: apps.length - heard - rejected,
    noReply: apps.filter((a) => !a.heard && !a.rejected && a.status === "no_reply").length,
    byRunner: apps.filter((a) => a.byRunner).length,
    old: apps.filter((a) => (ageWhenSent(a) ?? 0) > 14).length,
    byAge: group(apps, ageLabel, ["0–3 days", "4–7 days", "8–14 days", "Over 14 days", "Date unknown"]),
    bySource: group(apps, (a) => SOURCE_LABEL[a.source] ?? a.source, []),
    byScore: group(apps, scoreLabel, ["80 and up", "70–79", "60–69", "Under 60", "No score"]),
    byResume: group(apps, (a) => (a.tailored ? "Tailored by Jobrx" : "Your LinkedIn resume"), ["Tailored by Jobrx", "Your LinkedIn resume"]),
  };
}

type Joined = {
  id: string;
  status: string;
  submitted_at: string | null;
  approved_at: string | null;
  last_status_at: string;
  jobs: { title: string; company_name: string; source: string; posted_at: string | null; first_seen_at: string | null };
  matches: { score: number | null } | null;
};

/** A user's sent applications, sent since `since` (all of them when null). */
export async function listSent(db: Db, userId: string, since: Date | null): Promise<SentApp[]> {
  const rows = unwrap(
    await db
      .from("applications")
      .select("id, status, submitted_at, approved_at, last_status_at, jobs!inner(title, company_name, source, posted_at, first_seen_at), matches(score)")
      .eq("user_id", userId)
      .in("status", [...SENT_STATUSES]),
    "list sent applications",
  ) as unknown as Joined[];
  const sentAt = (r: Joined) => r.submitted_at ?? r.approved_at ?? r.last_status_at;
  const kept = rows.filter((r) => !since || Date.parse(sentAt(r)) >= since.getTime());
  const ids = kept.map((r) => r.id);
  const events: { application_id: string | null; to_status: string | null; cause: string; created_at: string }[] = [];
  const tailored = new Set<string>();
  for (let i = 0; i < ids.length; i += 200) {
    const chunk = ids.slice(i, i + 200);
    events.push(
      ...unwrap(
        await db.from("application_events").select("application_id, to_status, cause, created_at").in("application_id", chunk).in("to_status", ["submitted", "responded", "interviewing", "offer", "rejected"]),
        "list application events",
      ),
    );
    for (const r of unwrap(await db.from("resumes").select("application_id").in("application_id", chunk), "list resumes")) if (r.application_id) tailored.add(r.application_id);
  }
  const reached = (id: string, statuses: string[]) => events.some((e) => e.application_id === id && statuses.includes(e.to_status ?? ""));
  return kept.map((r) => {
    const submitted = events.filter((e) => e.application_id === r.id && e.to_status === "submitted").sort((a, b) => a.created_at.localeCompare(b.created_at))[0];
    return {
      id: r.id,
      title: r.jobs.title,
      company: r.jobs.company_name,
      status: r.status,
      source: r.jobs.source,
      score: r.matches?.score ?? null,
      sentAt: sentAt(r),
      postedAt: r.jobs.posted_at ?? r.jobs.first_seen_at,
      heard: ["responded", "interviewing", "offer"].includes(r.status) || reached(r.id, ["responded", "interviewing", "offer"]),
      rejected: r.status === "rejected" || reached(r.id, ["rejected"]),
      byRunner: submitted ? submitted.cause.startsWith("worker:") : false,
      tailored: tailored.has(r.id),
    };
  });
}
