// Removes jobs nobody applied to once they're no use: LinkedIn postings that say they stopped taking applications
// (a few looked at each run), LinkedIn jobs first seen over a month ago, and board jobs closed for a week. A job
// with an application is never removed (the database refuses it too). Runs after discover, with the service role.
import type { Db } from "@/server/db/types";
import { unwrap } from "@/server/core/errors";
import { checkLinkedInPosting, type PostingCheck } from "@/server/modules/apply/posting-closed";
import { defaultSleep } from "@/server/integrations/ats/http";
import { listJobIdsWithApplications } from "./jobs.repository";

/** LinkedIn jobs nobody applied to are removed this long after they were first seen. */
export const OLD_LINKEDIN_DAYS = 30;
/** Board jobs nobody applied to are removed this long after they closed (a board can list one again). */
export const CLOSED_GRACE_DAYS = 7;
/** LinkedIn postings looked at per run, the least recently confirmed open first. */
export const CHECKS_PER_RUN = 50;
/** Looks in a row that tell nothing (blocked, rate-limited) before stopping for this run. */
const UNKNOWN_IN_A_ROW = 5;
const DAY = 86_400_000;
const PAGE = 1000;

/** What a cleanup needs; tests pass a fake look at LinkedIn, the time and their own companies. */
export type CleanupDeps = {
  /** Service-role client. */
  db: Db;
  now?: () => Date;
  /** Looks at a LinkedIn posting (default: its public page). */
  check?: PostingCheck;
  sleep?: (ms: number) => Promise<void>;
  /** Pause between two looks at LinkedIn (default 1s). */
  delayMs?: number;
  checksPerRun?: number;
  /** Count and list what would go, removing nothing (nothing is marked as looked at either). */
  dryRun?: boolean;
  /** Only these companies' jobs (tests). */
  onlyCompanyIds?: string[];
  log?: (line: string) => void;
};

/** What a cleanup did (or, in a dry run, would do), with a few titles of each kind. */
export type CleanupResult = {
  checked: number;
  gone: number;
  old: number;
  closed: number;
  examples: { gone: string[]; old: string[]; closed: string[] };
};

type JobRow = { id: string; title: string; company_name: string; external_id: string | null };
const label = (j: JobRow) => `${j.title} at ${j.company_name}`;

/** Every job a query matches, paged past PostgREST's 1,000-row limit. */
async function allRows(page: (from: number, to: number) => PromiseLike<{ data: JobRow[] | null; error: { message: string; code?: string } | null }>, operation: string): Promise<JobRow[]> {
  const all: JobRow[] = [];
  for (let from = 0; ; from += PAGE) {
    const rows = unwrap(await page(from, from + PAGE - 1), operation);
    all.push(...rows);
    if (rows.length < PAGE) return all;
  }
}

/** Deletes jobs, one batch at a time; when a batch is refused (one got an application meanwhile), one by one. */
async function removeJobs(db: Db, ids: string[], log: (line: string) => void): Promise<number> {
  let removed = 0;
  for (let i = 0; i < ids.length; i += 200) {
    const batch = ids.slice(i, i + 200);
    const res = await db.from("jobs").delete().in("id", batch).select("id");
    if (!res.error) {
      removed += res.data.length;
      continue;
    }
    for (const id of batch) {
      const one = await db.from("jobs").delete().eq("id", id).select("id");
      if (one.error) log(`kept job ${id}: ${one.error.message}`);
      else removed += one.data.length;
    }
  }
  return removed;
}

/**
 * Removes jobs nobody applied to that are no use: LinkedIn postings that stopped taking applications, LinkedIn
 * jobs first seen over {@link OLD_LINKEDIN_DAYS} days ago, and board jobs closed over {@link CLOSED_GRACE_DAYS}
 * days ago. Their matches go with them.
 */
export async function cleanUpJobs(deps: CleanupDeps): Promise<CleanupResult> {
  const { db, now = () => new Date(), check = (id) => checkLinkedInPosting(id), sleep = defaultSleep, delayMs = 1000, dryRun = false, log = () => {} } = deps;
  const limit = deps.checksPerRun ?? CHECKS_PER_RUN;
  const scoped = <Q extends { in: (column: string, values: string[]) => Q }>(q: Q) => (deps.onlyCompanyIds ? q.in("company_id", deps.onlyCompanyIds) : q);
  const at = now();
  const oldCutoff = new Date(at.getTime() - OLD_LINKEDIN_DAYS * DAY).toISOString();
  const closedCutoff = new Date(at.getTime() - CLOSED_GRACE_DAYS * DAY).toISOString();
  const applied = await listJobIdsWithApplications(db);
  const unapplied = (rows: JobRow[]) => rows.filter((j) => !applied.has(j.id));

  const old = unapplied(
    await allRows(
      (from, to) => scoped(db.from("jobs").select("id, title, company_name, external_id").eq("source", "linkedin").lt("first_seen_at", oldCutoff)).order("id").range(from, to),
      "list old LinkedIn jobs",
    ),
  );
  const closed = unapplied(
    await allRows(
      (from, to) => scoped(db.from("jobs").select("id, title, company_name, external_id").lt("closed_at", closedCutoff)).order("id").range(from, to),
      "list closed jobs",
    ),
  ).filter((j) => !old.some((o) => o.id === j.id));

  // The LinkedIn postings to look at: open, not old, nobody applied, the least recently confirmed open first.
  const candidates = unapplied(
    unwrap(
      await scoped(db.from("jobs").select("id, title, company_name, external_id").eq("source", "linkedin").is("closed_at", null).gte("first_seen_at", oldCutoff))
        .order("last_seen_at", { ascending: true })
        .limit(limit + applied.size),
      "list LinkedIn jobs to check",
    ),
  ).slice(0, limit);
  const gone: JobRow[] = [];
  let checked = 0;
  let unknown = 0;
  for (const [i, job] of candidates.entries()) {
    if (!job.external_id) continue;
    if (i > 0) await sleep(delayMs);
    const state = await check(job.external_id);
    checked++;
    if (state === "closed") gone.push(job);
    if (state === "open" && !dryRun) await db.from("jobs").update({ last_seen_at: now().toISOString() }).eq("id", job.id);
    unknown = state === "unknown" ? unknown + 1 : 0;
    if (unknown >= UNKNOWN_IN_A_ROW) {
      log(`stopped looking at LinkedIn postings after ${unknown} that told nothing in a row`);
      break;
    }
  }

  const examples = { gone: gone.slice(0, 5).map(label), old: old.slice(0, 5).map(label), closed: closed.slice(0, 5).map(label) };
  if (dryRun) return { checked, gone: gone.length, old: old.length, closed: closed.length, examples };

  // Applications made since the list was read keep their job.
  const appliedNow = await listJobIdsWithApplications(db);
  const keep = (rows: JobRow[]) => rows.filter((j) => !appliedNow.has(j.id)).map((j) => j.id);
  return {
    checked,
    gone: await removeJobs(db, keep(gone), log),
    old: await removeJobs(db, keep(old), log),
    closed: await removeJobs(db, keep(closed), log),
    examples,
  };
}
