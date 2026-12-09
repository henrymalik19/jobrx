// Recruiters' Paraform lists. A recruiter emails a link to a personal list of roles; email tracking finds the
// link and imports the list: the roles the recruiter put on it, and the roles Paraform suggests alongside that
// pass your search filters (a few dozen at most). They're saved as jobs under their companies, which you then
// follow, so matching scores them. A role the recruiter put there (or one you add from To do) is "wanted":
// prepare makes its application whatever its score, since someone reached out about it.
import { z } from "zod";
import type { Db, Json } from "@/server/db/types";
import { unwrap, ValidationError } from "@/server/core/errors";
import {
  fetchParaformList,
  fetchParaformRole,
  paraformRoleUrl,
  type ParaformList,
  type ParaformListRole,
  type ParaformRole,
} from "@/server/integrations/ats/paraform";
import { getJobFilter, getTitleFilter } from "@/server/modules/criteria/criteria.service";
import { jobFilterReason } from "@/server/modules/criteria/job-filter";
import { passesTitleFilter } from "@/server/modules/criteria/title-filter";
import { insertDiscoveredJobs, type NewJob } from "@/server/modules/jobs/jobs.repository";
import { getUserSetting, putUserSetting } from "@/server/modules/settings/settings.repository";
import { dedupKey } from "@/shared/text";
import { companyFor, plainText } from "./linkedin-jobs";

/** The user setting that keeps the lists a user was sent. */
export const PARAFORM_LISTS_KEY = "paraform_lists";
/** The most suggested roles kept from one list (the recruiter's own are always kept). */
export const MAX_SUGGESTED = 25;
/** How often a list is read again for roles added since. */
export const RECHECK_MS = 6 * 60 * 60 * 1000;

const savedList = z.object({
  id: z.string(),
  recruiter: z.string().nullable(),
  /** The email's subject, for To do. */
  subject: z.string().nullable().default(null),
  found_at: z.string(),
  checked_at: z.string(),
  /** Role ids the recruiter put on the list. */
  recruiter_roles: z.array(z.string()).default([]),
  /** Suggested role ids saved as jobs. */
  suggested: z.array(z.string()).default([]),
  /** Suggested role ids you added from To do. */
  wanted: z.array(z.string()).default([]),
  /** Role ids you marked Not for me. */
  dismissed: z.array(z.string()).default([]),
});
/** A list as kept for a user. */
export type SavedList = z.infer<typeof savedList>;

/** The lists a user was sent, newest first. */
export async function getParaformLists(db: Db, userId: string): Promise<SavedList[]> {
  const parsed = z.array(savedList).safeParse((await getUserSetting(db, userId, PARAFORM_LISTS_KEY)) ?? []);
  return parsed.success ? parsed.data.sort((a, b) => b.found_at.localeCompare(a.found_at)) : [];
}

async function saveLists(db: Db, userId: string, lists: SavedList[]): Promise<void> {
  await putUserSetting(db, userId, PARAFORM_LISTS_KEY, lists as unknown as NonNullable<Json>);
}

/** What an import needs; tests pass fakes. */
export type ImportDeps = {
  fetchList?: (listId: string) => Promise<ParaformList>;
  fetchRole?: (roleId: string) => Promise<ParaformRole>;
  now?: () => Date;
  log?: (line: string) => void;
};

/**
 * Which of a list's roles to save: every role the recruiter put there, then the suggested ones your title,
 * work-type and location filters keep (at most {@link MAX_SUGGESTED}, the ones already kept first).
 */
export function pickRoles(
  list: ParaformList,
  keep: (role: ParaformListRole) => boolean,
  already: ReadonlySet<string> = new Set(),
): { recruiter: ParaformListRole[]; suggested: ParaformListRole[] } {
  const recruiter = list.roles.filter((r) => r.recruiterAdded);
  const others = list.roles.filter((r) => !r.recruiterAdded && keep(r));
  const suggested = [...others.filter((r) => already.has(r.id)), ...others.filter((r) => !already.has(r.id))].slice(0, MAX_SUGGESTED);
  return { recruiter, suggested };
}

/** A role as a job to save (its text from its details). */
function toJob(listId: string, role: ParaformListRole, details: ParaformRole, company: { id: string; name: string }): NewJob {
  const url = paraformRoleUrl(listId, role.id);
  return {
    company_id: company.id,
    company_name: company.name,
    source: "paraform",
    external_id: role.id,
    url,
    apply_url: url,
    title: role.title,
    location: role.location,
    remote_type: role.remoteType,
    salary_min: role.salaryMin,
    salary_max: role.salaryMax,
    salary_currency: role.salaryMin || role.salaryMax ? "USD" : null,
    description_md: plainText(details.descriptionHtml.replace(/<\/(p|li|h3)>/g, "\n"), { lines: true }) || null,
    posted_at: null,
    dedup_key: dedupKey(company.name, role.title, role.location),
    raw: { paraform_list: listId },
  };
}

/**
 * Imports a recruiter's list for a user (new, or read again): saves its roles as jobs and keeps the list.
 *
 * @param db - A service-role client (jobs and companies are shared).
 * @returns How many roles were saved as new jobs.
 */
export async function importParaformList(
  db: Db,
  userId: string,
  listId: string,
  opts: ImportDeps & { subject?: string | null } = {},
): Promise<{ inserted: number; duplicates: number; recruiterRoles: number }> {
  const { fetchList = fetchParaformList, fetchRole = fetchParaformRole, now = () => new Date(), log = () => {} } = opts;
  const [list, lists, titleFilter, jobFilter] = await Promise.all([
    fetchList(listId),
    getParaformLists(db, userId),
    getTitleFilter(db, userId),
    getJobFilter(db, userId),
  ]);
  const before = lists.find((l) => l.id === listId);
  const keep = (r: ParaformListRole) =>
    passesTitleFilter(r.title, titleFilter) &&
    !jobFilterReason({ remote_type: r.remoteType, locations: r.location ? r.location.split("; ") : [], posted_at: null }, jobFilter, now());
  const picked = pickRoles(list, keep, new Set(before?.suggested ?? []));

  // Details only for roles not saved yet (a list read again has mostly known roles).
  const known = new Set(
    unwrap(await db.from("jobs").select("external_id").eq("source", "paraform").in("external_id", [...picked.recruiter, ...picked.suggested].map((r) => r.id)), "known paraform roles")
      .map((j) => j.external_id),
  );
  const rows: NewJob[] = [];
  for (const role of [...picked.recruiter, ...picked.suggested]) {
    if (known.has(role.id)) continue;
    const details = await fetchRole(role.id).catch((err) => {
      log(`paraform: couldn't read role ${role.id}: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    });
    if (!details?.active) continue;
    const company = await companyFor(db, role.company);
    unwrap(await db.from("user_companies").upsert({ user_id: userId, company_id: company.id }, { onConflict: "user_id,company_id", ignoreDuplicates: true }).select("company_id"), "follow company");
    rows.push(toJob(listId, role, details, company));
  }
  const saved = rows.length ? await insertDiscoveredJobs(db, rows) : { inserted: 0, duplicates: 0 };

  const at = now().toISOString();
  const next: SavedList = {
    id: listId,
    recruiter: list.recruiter ?? before?.recruiter ?? null,
    subject: opts.subject ?? before?.subject ?? null,
    found_at: before?.found_at ?? at,
    checked_at: at,
    recruiter_roles: picked.recruiter.map((r) => r.id),
    suggested: [...new Set([...(before?.suggested ?? []), ...picked.suggested.map((r) => r.id)])],
    wanted: before?.wanted ?? [],
    dismissed: before?.dismissed ?? [],
  };
  await saveLists(db, userId, [next, ...lists.filter((l) => l.id !== listId)]);
  return { ...saved, recruiterRoles: picked.recruiter.length };
}

/** Reads again the lists not checked in the last {@link RECHECK_MS}, for roles added since. */
export async function recheckParaformLists(db: Db, userId: string, opts: ImportDeps = {}): Promise<number> {
  const now = opts.now?.() ?? new Date();
  let inserted = 0;
  for (const list of await getParaformLists(db, userId)) {
    if (now.getTime() - Date.parse(list.checked_at) < RECHECK_MS) continue;
    inserted += (await importParaformList(db, userId, list.id, opts)).inserted;
  }
  return inserted;
}

/** The roles of a user's lists that are wanted (the recruiter's, and those you added), not dismissed. */
export function wantedRoleIds(lists: SavedList[]): string[] {
  return [...new Set(lists.flatMap((l) => [...l.recruiter_roles, ...l.wanted].filter((id) => !l.dismissed.includes(id))))];
}

/** The jobs prepare makes applications for whatever their score: the wanted roles' jobs. */
export async function wantedJobIds(db: Db, userId: string): Promise<string[]> {
  const roles = wantedRoleIds(await getParaformLists(db, userId));
  if (roles.length === 0) return [];
  return unwrap(await db.from("jobs").select("id").eq("source", "paraform").in("external_id", roles), "wanted paraform jobs").map((j) => j.id);
}

/** The list a role is on for this user (where its application is), or null. */
export async function listForRole(db: Db, userId: string, roleId: string): Promise<string | null> {
  const lists = await getParaformLists(db, userId);
  return lists.find((l) => l.recruiter_roles.includes(roleId) || l.suggested.includes(roleId))?.id ?? null;
}

/** One role of a list as To do shows it. */
export type OutreachRole = {
  roleId: string;
  jobId: string;
  title: string;
  company: string;
  location: string | null;
  salaryMin: number | null;
  salaryMax: number | null;
  salaryCurrency: string | null;
  /** The match score, once matching has scored it. */
  score: number | null;
  /** Why your filters ruled it out, when they did. */
  filtered: string | null;
  application: { id: string; status: string; applyNote: string | null } | null;
  /** The application's written answers (drafted, or yours), in form order. */
  answers: { question: string; answer: string }[];
};

/** A recruiter's list as To do shows it. */
export type Outreach = {
  listId: string;
  recruiter: string | null;
  subject: string | null;
  foundAt: string;
  /** The roles the recruiter put there, and the ones you added. */
  roles: OutreachRole[];
  /** Suggested roles matching scored, best first, not added or dismissed. */
  more: OutreachRole[];
};

/** How many suggested roles To do shows per list. */
export const MORE_SHOWN = 5;

/** A user's recruiter lists with their roles' scores, applications and drafted answers, for To do. */
export async function listOutreach(db: Db, userId: string): Promise<Outreach[]> {
  const lists = await getParaformLists(db, userId);
  const roleIds = [...new Set(lists.flatMap((l) => [...l.recruiter_roles, ...l.suggested]))];
  if (roleIds.length === 0) return [];
  const jobs = unwrap(
    await db
      .from("jobs")
      .select("id, external_id, title, company_name, location, salary_min, salary_max, salary_currency, closed_at, matches(score, status, hard_filter_reason, user_id), applications(id, status, apply_note, user_id)")
      .eq("source", "paraform")
      .in("external_id", roleIds)
      .eq("matches.user_id", userId)
      .eq("applications.user_id", userId),
    "list recruiter roles",
  );
  const appIds = jobs.flatMap((j) => j.applications.map((a) => a.id));
  const questions = appIds.length
    ? unwrap(
        await db.from("application_questions").select("application_id, question, answer, field_type, sort_order").in("application_id", appIds).order("sort_order"),
        "list recruiter role answers",
      )
    : [];
  const byRole = new Map(
    jobs.map((j): [string, OutreachRole] => {
      const match = j.matches[0];
      const app = j.applications[0] ?? null;
      return [j.external_id ?? "", {
        roleId: j.external_id ?? "",
        jobId: j.id,
        title: j.title,
        company: j.company_name,
        location: j.location,
        salaryMin: j.salary_min,
        salaryMax: j.salary_max,
        salaryCurrency: j.salary_currency,
        score: match?.status === "scored" ? match.score : null,
        filtered: match?.status === "filtered" ? match.hard_filter_reason : null,
        application: app ? { id: app.id, status: app.status, applyNote: app.apply_note } : null,
        answers: questions
          .filter((q) => q.application_id === app?.id && q.field_type !== "file" && q.answer)
          .map((q) => ({ question: q.question, answer: q.answer! })),
      }];
    }),
  );
  return lists.map((l) => {
    const pick = (ids: string[]) => ids.flatMap((id) => byRole.get(id) ?? []);
    const shown = new Set([...l.recruiter_roles, ...l.wanted]);
    return {
      listId: l.id,
      recruiter: l.recruiter,
      subject: l.subject,
      foundAt: l.found_at,
      roles: pick([...shown]).filter((r) => !l.dismissed.includes(r.roleId) || r.application),
      more: pick(l.suggested)
        .filter((r) => !shown.has(r.roleId) && !l.dismissed.includes(r.roleId) && !r.application && r.score != null)
        .sort((a, b) => (b.score ?? 0) - (a.score ?? 0))
        .slice(0, MORE_SHOWN),
    };
  });
}

/** Marks a role on one of your lists wanted (Add) or dismissed (Not for me). */
export async function setRoleChoice(db: Db, userId: string, roleId: string, choice: "add" | "dismiss"): Promise<void> {
  const lists = await getParaformLists(db, userId);
  const list = lists.find((l) => l.recruiter_roles.includes(roleId) || l.suggested.includes(roleId));
  if (!list) throw new ValidationError("That role isn't on any of your recruiters' lists.");
  const without = (ids: string[]) => ids.filter((id) => id !== roleId);
  const next: SavedList =
    choice === "add"
      ? { ...list, wanted: [...without(list.wanted), roleId], dismissed: without(list.dismissed) }
      : { ...list, wanted: without(list.wanted), dismissed: [...without(list.dismissed), roleId] };
  await saveLists(db, userId, lists.map((l) => (l.id === list.id ? next : l)));
}
