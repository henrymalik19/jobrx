import { z } from "zod";
import type { Db, Json, Row } from "@/server/db/types";
import type { JobFilters } from "./job-filters";
import { unwrap } from "@/server/core/errors";

const PAGE = 1000;

/** A job ready to insert: a parsed posting plus company fields and `dedup_key`. */
export type NewJob = {
  company_id: string;
  company_name: string;
  source: string;
  external_id: string;
  url: string;
  apply_url: string | null;
  title: string;
  location: string | null;
  remote_type: string;
  salary_min: number | null;
  salary_max: number | null;
  salary_currency: string | null;
  description_md: string | null;
  posted_at: string | null;
  dedup_key: string;
  raw: Record<string, unknown>;
};

const insertResult = z.object({ inserted: z.number(), duplicates: z.number() });
const syncResult = z.object({ seen: z.number(), closed: z.number() });

/**
 * The Jobs-page filters as plain clauses, so the same filters apply whether
 * the query starts from `jobs` or from `matches` (joined to jobs).
 */
export function jobFilterClauses(filters: JobFilters, now: Date) {
  const days = (n: string) => new Date(now.getTime() - Number(n) * 86_400_000).toISOString();
  return {
    /** PostgREST `or()` text search, or null. */
    text: filters.q ? `title.ilike.%${filters.q}%,company_name.ilike.%${filters.q}%` : null,
    eq: [
      ...(filters.remote !== "any" ? [["remote_type", filters.remote] as const] : []),
      ...(filters.site !== "any" ? [["source", filters.site] as const] : []),
    ],
    isNull: filters.state === "open" ? ["closed_at"] : [],
    notNull: filters.state === "closed" ? ["closed_at"] : [],
    // Jobs without a posting date are rare (every supported board sends one) and are left out by "posted".
    gte: [
      ...(filters.posted !== "any" ? [["posted_at", days(filters.posted)] as const] : []),
      ...(filters.found !== "any" ? [["first_seen_at", days(filters.found)] as const] : []),
    ],
  };
}

/** Columns shown in job lists. */
export const LIST_COLUMNS =
  "id, title, company_name, company_id, location, remote_type, salary_min, salary_max, salary_currency, posted_at, first_seen_at, closed_at, url, source";

/** One row of the Jobs list. */
export type JobListItem = Pick<
  Row<"jobs">,
  | "id" | "title" | "company_name" | "company_id" | "location" | "remote_type" | "salary_min" | "salary_max" | "salary_currency"
  | "posted_at" | "first_seen_at" | "closed_at" | "url" | "source"
>;

/** A full job, for the detail page. */
export type Job = Row<"jobs">;

/**
 * One page of jobs matching the filters, plus the total match count.
 *
 * @param page - 1-based page number.
 */
export async function searchJobs(
  db: Db,
  filters: JobFilters,
  page: number,
  pageSize: number,
  now: Date,
): Promise<{ rows: JobListItem[]; total: number }> {
  const c = jobFilterClauses(filters, now);
  let query = db.from("jobs").select(LIST_COLUMNS, { count: "exact" });
  if (c.text) query = query.or(c.text);
  for (const [col, value] of c.eq) query = query.eq(col, value);
  for (const col of c.isNull) query = query.is(col, null);
  for (const col of c.notNull) query = query.not(col, "is", null);
  for (const [col, value] of c.gte) query = query.gte(col, value);
  query =
    filters.sort === "posted"
      ? query.order("posted_at", { ascending: false, nullsFirst: false })
      : query.order("first_seen_at", { ascending: false });
  const from = (page - 1) * pageSize;
  const res = await query.order("id").range(from, from + pageSize - 1);
  if (res.error) unwrap(res, "search jobs");
  return { rows: (res.data ?? []) as JobListItem[], total: res.count ?? 0 };
}

/** One job by id, or `null` when it doesn't exist. */
export async function getJob(db: Db, id: string): Promise<Job | null> {
  const res = await db.from("jobs").select("*").eq("id", id).maybeSingle();
  if (res.error) unwrap(res, "get job");
  return res.data;
}


/** The most recently found open jobs. */
export async function recentJobs(db: Db, limit: number): Promise<JobListItem[]> {
  return unwrap(
    await db.from("jobs").select(LIST_COLUMNS).is("closed_at", null).order("first_seen_at", { ascending: false }).limit(limit),
    "recent jobs",
  ) as JobListItem[];
}

/** The fields matching needs from a job. */
export type MatchableJobRow = Pick<
  Row<"jobs">,
  | "id" | "title" | "company_name" | "location" | "remote_type" | "salary_min" | "salary_max" | "salary_currency"
  | "description_md" | "posted_at" | "first_seen_at"
>;

const MATCHABLE_COLUMNS =
  "id, title, company_name, location, remote_type, salary_min, salary_max, salary_currency, description_md, posted_at, first_seen_at";

/**
 * Open jobs from active companies the user follows (paused boards' jobs are left out), newest first, paged past
 * PostgREST's 1,000-row limit. Only the ids are listed for every job; the full rows (descriptions included) are
 * read just for the ones `wanted` keeps, since match runs every few minutes and has already scored nearly all of
 * them.
 */
export async function listOpenJobsForMatching(
  db: Db,
  userId: string,
  wanted: (jobId: string) => boolean = () => true,
): Promise<MatchableJobRow[]> {
  const ids: string[] = [];
  for (let from = 0; ; from += PAGE) {
    const rows = unwrap(
      await db
        .from("jobs")
        // Empty embeds: they only filter (active company, followed by the user) and add nothing to each id.
        .select("id, companies!inner(user_companies!inner())")
        .is("closed_at", null)
        .eq("companies.active", true)
        .eq("companies.user_companies.user_id", userId)
        .order("first_seen_at", { ascending: false })
        .order("id")
        .range(from, from + PAGE - 1),
      "list jobs for matching",
    );
    ids.push(...rows.map((r) => r.id).filter(wanted));
    if (rows.length < PAGE) break;
  }
  const byId = new Map<string, MatchableJobRow>();
  for (let i = 0; i < ids.length; i += 200) {
    const rows = unwrap(await db.from("jobs").select(MATCHABLE_COLUMNS).in("id", ids.slice(i, i + 200)), "read jobs for matching");
    for (const row of rows) byId.set(row.id, row);
  }
  // Newest first, as listed (a job closed in between is dropped).
  return ids.flatMap((id) => byId.get(id) ?? []);
}

/** The fields needed to re-check a saved job against the discovery filters. */
export type FilterableSavedJob = Pick<Row<"jobs">, "id" | "title" | "location" | "remote_type" | "posted_at" | "raw">;

/** Some jobs' filter fields, fetched in batches. */
export async function jobsForFiltering(db: Db, ids: string[]): Promise<FilterableSavedJob[]> {
  const all: FilterableSavedJob[] = [];
  for (let i = 0; i < ids.length; i += 200) {
    all.push(
      ...unwrap(
        await db.from("jobs").select("id, title, location, remote_type, posted_at, raw").in("id", ids.slice(i, i + 200)),
        "jobs for filtering",
      ),
    );
  }
  return all;
}

/** Every saved job's filter fields, paged past PostgREST's 1,000-row limit. */
export async function listJobsForFiltering(db: Db): Promise<FilterableSavedJob[]> {
  const all: FilterableSavedJob[] = [];
  for (let from = 0; ; from += PAGE) {
    const rows = unwrap(
      await db
        .from("jobs")
        .select("id, title, location, remote_type, posted_at, raw")
        .order("id")
        .range(from, from + PAGE - 1),
      "list jobs for filtering",
    );
    all.push(...rows);
    if (rows.length < PAGE) return all;
  }
}

/** Ids of jobs that have an application (never deleted by cleanup). */
export async function listJobIdsWithApplications(db: Db): Promise<Set<string>> {
  const rows = unwrap(await db.from("applications").select("job_id"), "list applied job ids");
  return new Set(rows.map((r) => r.job_id));
}

/** Deletes jobs by id in batches. */
export async function deleteJobs(db: Db, ids: string[]): Promise<void> {
  for (let i = 0; i < ids.length; i += 200) {
    const res = await db.from("jobs").delete().in("id", ids.slice(i, i + 200));
    if (res.error) unwrap(res, "delete jobs");
  }
}

/** Total number of jobs, open or closed. */
export async function countJobs(db: Db): Promise<number> {
  const res = await db.from("jobs").select("id", { count: "exact", head: true });
  if (res.error) unwrap(res, "count jobs");
  return res.count ?? 0;
}

/**
 * External ids of every job already stored for one company board, paged past
 * PostgREST's 1,000-row limit.
 */
export async function listExternalIds(db: Db, companyId: string, source: string): Promise<Set<string>> {
  const ids = new Set<string>();
  for (let from = 0; ; from += PAGE) {
    const rows = unwrap(
      await db
        .from("jobs")
        .select("external_id")
        .eq("company_id", companyId)
        .eq("source", source)
        .order("id")
        .range(from, from + PAGE - 1),
      "list external ids",
    );
    for (const r of rows) if (r.external_id) ids.add(r.external_id);
    if (rows.length < PAGE) return ids;
  }
}

/**
 * Inserts new jobs through `insert_discovered_jobs` (service role only). Rows
 * that collide on `(source, external_id)` or `dedup_key` are skipped.
 */
export async function insertDiscoveredJobs(db: Db, jobs: NewJob[]): Promise<{ inserted: number; duplicates: number }> {
  const res = await db.rpc("insert_discovered_jobs", { p_jobs: jobs as unknown as Json });
  return insertResult.parse(unwrap(res, "insert jobs"));
}

/**
 * Records a successful board fetch through `sync_board` (service role only):
 * listed jobs get `last_seen_at` (and reopen), unlisted ones close. Never call
 * after a failed fetch.
 *
 * @param externalIds - Every id the board listed, including filtered-out ones.
 */
export async function syncBoard(
  db: Db,
  companyId: string,
  source: string,
  externalIds: string[],
): Promise<{ seen: number; closed: number }> {
  const res = await db.rpc("sync_board", { p_company_id: companyId, p_source: source, p_external_ids: externalIds });
  return syncResult.parse(unwrap(res, "sync board"));
}
