// Jobs the apply runner found in a LinkedIn search (Easy Apply only), saved like jobs from a company's board:
// under their company (found by name, or added without a board), which you follow, so matching scores them
// against your criteria and company limits apply. The same posting seen on the company's own board is
// skipped (same company, title and location).
import { z } from "zod";
import type { Db } from "@/server/db/types";
import { insertDiscoveredJobs, type NewJob } from "@/server/modules/jobs/jobs.repository";
import { unwrap } from "@/server/core/errors";
import { dedupKey } from "@/shared/text";

/**
 * Text from a job page as plain text: tags, control and invisible format characters removed, spaces collapsed
 * (line breaks kept, at most one blank line in a row when `lines`). These jobs are shared with everyone who follows
 * the company and go into Claude prompts, so nothing a page (or a runner) sends gets in as markup.
 */
export function plainText(text: string, opts: { lines?: boolean } = {}): string {
  const stripped = text
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/[<>]/g, " ")
    .replace(/\r\n?/g, "\n")
    .replace(/[\p{Cf}]|[^\P{Cc}\n\t]/gu, " ");
  return opts.lines
    ? stripped.replace(/[ \t]+/g, " ").replace(/ *\n */g, "\n").replace(/\n{3,}/g, "\n\n").trim()
    : stripped.replace(/\s+/g, " ").trim();
}

/** The most a salary from a job page can be (a bigger number is a misread, not a salary). */
const MAX_SALARY = 10_000_000;
const oneLine = (max: number) => z.string().max(max * 2).transform((s) => plainText(s).slice(0, max));

/** One job as read from LinkedIn's job page; only these fields, checked and turned to plain text. */
export const linkedinJobSchema = z
  .object({
    id: z.string().regex(/^\d{5,20}$/),
    title: oneLine(300).pipe(z.string().min(1)),
    company: oneLine(200).pipe(z.string().min(1)),
    location: oneLine(200).nullable().transform((s) => s || null),
    remoteType: z.enum(["remote", "hybrid", "onsite", "unknown"]),
    salaryMin: z.number().int().positive().max(MAX_SALARY).nullable(),
    salaryMax: z.number().int().positive().max(MAX_SALARY).nullable(),
    description: z.string().max(40_000).transform((s) => plainText(s, { lines: true })),
    postedAt: z
      .string()
      .datetime()
      .nullable()
      // A date in the future is a misread: none.
      .transform((d) => (d && new Date(d).getTime() > Date.now() + 86_400_000 ? null : d)),
  })
  .strict()
  .refine((j) => j.salaryMin == null || j.salaryMax == null || j.salaryMin <= j.salaryMax, { message: "salaryMin is above salaryMax" });
/** A job read from LinkedIn. */
export type LinkedInJob = z.infer<typeof linkedinJobSchema>;

/** A company by name (or another name it goes by); added without a board when there's none. */
export async function companyFor(db: Db, name: string): Promise<{ id: string; name: string }> {
  const pattern = name.replace(/[\\%_]/g, (c) => `\\${c}`);
  const found = unwrap(await db.from("companies").select("id, name").ilike("name", pattern).order("created_at").limit(1), "find company");
  if (found[0]) return found[0];
  const other = unwrap(await db.from("companies").select("id, name").contains("other_names", [name]).limit(1), "find company by other name");
  if (other[0]) return other[0];
  return unwrap(await db.from("companies").insert({ name, ats: "other" }).select("id, name").single(), "add company");
}

/**
 * Saves LinkedIn jobs for a user: each under its company, which the user then follows.
 *
 * @param db - A service-role client (jobs and companies are shared).
 * @returns How many were new, and how many were already known.
 */
export async function saveLinkedInJobs(db: Db, userId: string, jobs: LinkedInJob[]): Promise<{ inserted: number; duplicates: number }> {
  const rows: NewJob[] = [];
  for (const j of jobs) {
    const company = await companyFor(db, j.company);
    unwrap(await db.from("user_companies").upsert({ user_id: userId, company_id: company.id }, { onConflict: "user_id,company_id", ignoreDuplicates: true }).select("company_id"), "follow company");
    const url = `https://www.linkedin.com/jobs/view/${j.id}/`;
    rows.push({
      company_id: company.id,
      company_name: company.name,
      source: "linkedin",
      external_id: j.id,
      url,
      apply_url: url,
      title: j.title,
      location: j.location,
      remote_type: j.remoteType,
      salary_min: j.salaryMin,
      salary_max: j.salaryMax,
      salary_currency: j.salaryMin || j.salaryMax ? "USD" : null,
      description_md: j.description || null,
      posted_at: j.postedAt,
      dedup_key: dedupKey(company.name, j.title, j.location),
      raw: { easy_apply: true },
    });
  }
  return rows.length ? insertDiscoveredJobs(db, rows) : { inserted: 0, duplicates: 0 };
}
