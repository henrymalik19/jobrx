// Recruiters to meet. Each week (Monday, UTC) a few companies are picked: the ones you always include, then those
// with the most open roles that match you. The runner looks on LinkedIn for one recruiter at each (Claude picks
// them, and says whether the company is a staffing agency). Each gets a plain connection request, no note, so your
// notes stay for hiring managers; once they accept, your hello is filled in for them. The runner only fills these
// in: you press Send. Each company is picked once, and nobody is reached twice.
import type { Db, Row } from "@/server/db/types";
import { check, maybe, unwrap, ValidationError } from "@/server/core/errors";
import type { StructuredCall } from "@/server/integrations/anthropic/claude";
import { loadProfileData } from "@/server/modules/profile/profile.repository";
import { totalYears } from "@/server/modules/profile/profile-data";
import { recordUsage } from "@/server/modules/usage/usage.service";
import {
  actOnContact,
  companyKey,
  fillTemplate,
  firstName,
  getOutreachSettings,
  MESSAGE_MAX,
  personKey,
  profileUrl,
  SEARCHES_PER_DAY,
  type PeopleSearch,
  type SearchResult,
} from "./linkedin-outreach";
import { buildRecruiterPickPrompt, recruiterPickSchema, type PersonResult } from "./outreach-prompts";
import { SENT_STATUSES } from "./outreach.service";

/** Applications still to apply to (their roles are open to you). */
const OPEN = ["queued", "manual", "needs_input", "approved"] as const;
/** How sure Claude must be that someone is a recruiter there now. */
const MIN_CONFIDENCE = 0.6;

/** The Monday (UTC) of a date's week, as YYYY-MM-DD. */
export function mondayOf(d: Date): string {
  const day = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  day.setUTCDate(day.getUTCDate() - ((day.getUTCDay() + 6) % 7));
  return day.toISOString().slice(0, 10);
}

/** A company you could meet a recruiter at: your open roles there that match you, best first. */
type Company = { company: string; key: string; roles: number; best: number | null; applied: number; titles: string[] };

type AppRow = { status: string; matches: { score: number | null } | null; jobs: { company_name: string; title: string; closed_at: string | null } };

/** Companies with open roles that match you (and how many you've applied to there), most roles first. */
async function companiesHiring(db: Db, userId: string): Promise<Company[]> {
  const apps = unwrap(
    await db
      .from("applications")
      .select("status, matches(score), jobs!inner(company_name, title, closed_at)")
      .eq("user_id", userId)
      .in("status", [...OPEN, ...SENT_STATUSES])
      .limit(5000),
    "list applications by company",
  ) as unknown as AppRow[];
  const byKey = new Map<string, Company & { scored: { title: string; score: number }[] }>();
  for (const a of apps) {
    const key = companyKey(a.jobs.company_name);
    if (!key) continue;
    const c = byKey.get(key) ?? { company: a.jobs.company_name.trim(), key, roles: 0, best: null, applied: 0, titles: [], scored: [] };
    if ((SENT_STATUSES as readonly string[]).includes(a.status)) c.applied++;
    else if (!a.jobs.closed_at) {
      c.roles++;
      const score = a.matches?.score ?? 0;
      c.best = Math.max(c.best ?? 0, score);
      c.scored.push({ title: a.jobs.title, score });
    }
    byKey.set(key, c);
  }
  return [...byKey.values()]
    .map(({ scored, ...c }) => ({ ...c, titles: [...new Set(scored.sort((x, y) => y.score - x.score).map((s) => s.title))].slice(0, 5) }))
    .sort((x, y) => y.roles - x.roles || (y.best ?? 0) - (x.best ?? 0) || x.company.localeCompare(y.company));
}

/** Companies already picked, or where you've reached someone: they aren't picked again. */
async function companiesDone(db: Db, userId: string): Promise<Set<string>> {
  const targets = unwrap(await db.from("recruiter_targets").select("company_key").eq("user_id", userId), "list companies picked");
  const contacts = unwrap(await db.from("outreach").select("company").eq("user_id", userId).eq("kind", "linkedin_contact"), "list companies reached");
  return new Set([...targets.map((t) => t.company_key), ...contacts.map((c) => companyKey(c.company ?? "")).filter(Boolean)]);
}

/**
 * Picks this week's companies, once a week while recruiters to meet is on: the ones you always include first,
 * then the most open roles that match you. Returns how many were picked (0 when this week's are already picked).
 */
export async function pickWeek(db: Db, userId: string, now: Date): Promise<number> {
  const settings = await getOutreachSettings(db, userId);
  if (!settings.recruiters) return 0;
  const week = mondayOf(now);
  const { count } = await db.from("recruiter_targets").select("id", { count: "exact", head: true }).eq("user_id", userId).eq("week", week);
  if ((count ?? 0) > 0) return 0;
  const done = await companiesDone(db, userId);
  const never = new Set(settings.recruiters_never.map(companyKey));
  const hiring = await companiesHiring(db, userId);
  const byKey = new Map(hiring.map((c) => [c.key, c]));
  const picks: (Company & { pinned: boolean })[] = [];
  const add = (c: Company, pinned: boolean) => {
    if (picks.length >= settings.recruiters_per_week || done.has(c.key) || never.has(c.key) || picks.some((p) => p.key === c.key)) return;
    picks.push({ ...c, pinned });
  };
  for (const name of settings.recruiters_always) {
    const key = companyKey(name);
    add(byKey.get(key) ?? { company: name.trim(), key, roles: 0, best: null, applied: 0, titles: [] }, true);
  }
  for (const c of hiring) if (c.roles > 0) add(c, false);
  if (picks.length === 0) return 0;
  const rows = picks.map((p) => ({ user_id: userId, company: p.company, company_key: p.key, week, roles: p.roles, best: p.best, applied: p.applied, pinned: p.pinned }));
  // (Another request picking at the same time: the unique company keeps each once.)
  const { error } = await db.from("recruiter_targets").upsert(rows, { onConflict: "user_id,company_key", ignoreDuplicates: true });
  if (error) throw new Error(`pick this week's companies: ${error.message}`);
  return picks.length;
}

/** The next company this week to look for a recruiter at, sharing the day's LinkedIn searches with applications. */
export async function nextRecruiterSearch(db: Db, userId: string, now: Date): Promise<PeopleSearch | null> {
  const settings = await getOutreachSettings(db, userId);
  if (!settings.recruiters) return null;
  await pickWeek(db, userId, now);
  const day = new Date(now.getTime() - 86_400_000).toISOString();
  const [{ count: apps }, { count: targets }] = await Promise.all([
    db.from("applications").select("id", { count: "exact", head: true }).eq("user_id", userId).gte("linkedin_searched_at", day),
    db.from("recruiter_targets").select("id", { count: "exact", head: true }).eq("user_id", userId).gte("searched_at", day),
  ]);
  if ((apps ?? 0) + (targets ?? 0) >= SEARCHES_PER_DAY) return null;
  const target = maybe(
    await db
      .from("recruiter_targets")
      .select("id, company")
      .eq("user_id", userId)
      .eq("week", mondayOf(now))
      .is("searched_at", null)
      .is("skipped_at", null)
      .order("pinned", { ascending: false })
      .order("roles", { ascending: false })
      .limit(1)
      .maybeSingle(),
    "next company to find a recruiter at",
  );
  if (!target) return null;
  return { targetId: target.id, company: target.company, title: "", searches: [{ role: "recruiter", keywords: `${target.company} recruiter` }] };
}

/**
 * Saves the recruiter found at a company picked this week: Claude picks one from the search results, and their
 * hello for once they accept is filled in. Left out: people you've reached before, and staffing agencies when
 * you've turned those off. The company is marked looked up either way. Returns who was saved, or null.
 */
export async function saveRecruiter(
  deps: { db: Db; userId: string; call: StructuredCall; now?: () => Date },
  targetId: string,
  results: SearchResult[],
): Promise<Row<"outreach"> | null> {
  const { db, userId, now = () => new Date() } = deps;
  const target = maybe(await db.from("recruiter_targets").select("*").eq("user_id", userId).eq("id", targetId).maybeSingle(), "read company picked");
  if (!target) throw new ValidationError("That company isn't yours or is gone.");
  if (target.searched_at) return null;
  const markSearched = async (skipped = false) =>
    check(
      await db.from("recruiter_targets").update({ searched_at: now().toISOString(), ...(skipped ? { skipped_at: now().toISOString() } : {}) }).eq("id", targetId),
      "mark company looked up",
    );

  const byKey = new Map<string, SearchResult & { key: string }>();
  for (const r of results.slice(0, 40)) {
    const key = personKey(r.url);
    if (key && !byKey.has(key)) byKey.set(key, { ...r, key, text: r.text.slice(0, 600) });
  }
  const { data: known } = await db.from("outreach").select("person_key").eq("user_id", userId).in("person_key", [...byKey.keys()]);
  for (const k of known ?? []) if (k.person_key) byKey.delete(k.person_key);
  const candidates = [...byKey.values()];
  if (candidates.length === 0) {
    await markSearched();
    return null;
  }

  const hiring = (await companiesHiring(db, userId)).find((c) => c.key === target.company_key);
  const indexed: PersonResult[] = candidates.map((c, index) => ({ index, search: "recruiter", text: c.text }));
  const res = await deps.call({
    ...buildRecruiterPickPrompt({ company: target.company, roles: hiring?.titles ?? [], results: indexed }),
    schema: recruiterPickSchema,
    maxTokens: 500,
    effort: "low",
  });
  await recordUsage(db, userId, { purpose: "linkedin_people", model: res.model, usage: res.usage });
  if (!res.output) throw new Error("Claude couldn't pick from the results");
  const pick = res.output;
  const person = pick.index == null || pick.confidence < MIN_CONFIDENCE ? undefined : candidates[pick.index];
  const settings = await getOutreachSettings(db, userId);
  if (!person || (pick.agency && !settings.recruiters_agencies)) {
    await markSearched(!!person);
    return null;
  }

  const profile = await loadProfileData(db, userId);
  const name = pick.name.trim().slice(0, 120) || person.text.split("\n")[0].trim().slice(0, 120);
  const role = hiring?.titles[0] ?? "engineering roles";
  const words = {
    first_name: firstName(name), role, company: target.company, my_name: profile.profile.preferred_name || profile.profile.first_name || "",
    years: String(Math.max(1, Math.round(totalYears(profile, now())))), days: "",
  };
  const saved = maybe(
    await db
      .from("outreach")
      .insert({
        user_id: userId,
        kind: "linkedin_contact",
        target_id: targetId,
        contact_role: "recruiter",
        company: target.company,
        subject: hiring?.titles[0] ?? null,
        person_name: name,
        person_title: pick.title.trim().slice(0, 200) || null,
        person_key: person.key,
        link_url: profileUrl(person.key),
        reason: pick.reason.trim().slice(0, 300) || null,
        agency: pick.agency,
        draft: null,
        message_draft: fillTemplate(settings.recruiter_message, words).slice(0, MESSAGE_MAX),
        status: "new",
      })
      .select("*")
      .maybeSingle(),
    "save recruiter to meet",
  );
  await markSearched();
  return saved;
}

/** A recruiter to meet, as the To do tab shows them. */
export type MeetContact = Pick<
  Row<"outreach">,
  "id" | "target_id" | "person_name" | "person_title" | "link_url" | "agency" | "status" | "message_draft" | "accepted_at" | "messaged_at" | "runner_step" | "runner_note"
>;
/** A company picked this week, with the recruiter found there (once looked up). */
export type MeetPick = { targetId: string; company: string; roles: number; best: number | null; applied: number; pinned: boolean; searched: boolean; contact: MeetContact | null };
/** The Recruiters to meet tab. */
export type Recruiters = {
  on: boolean;
  perWeek: number;
  picks: MeetPick[];
  /** Recruiters who accepted, to say hello to (and ones whose hello is with the runner). */
  accepted: (MeetContact & { company: string })[];
  /** Companies you could still meet someone at. */
  companies: number;
};

const MEET_COLUMNS = "id, target_id, company, person_name, person_title, link_url, agency, status, message_draft, accepted_at, messaged_at, runner_step, runner_note";

/** This week's companies and recruiters, and those who accepted (picking this week's first when it's time). */
export async function listRecruiters(db: Db, userId: string, now: Date): Promise<Recruiters> {
  const settings = await getOutreachSettings(db, userId);
  if (settings.recruiters) await pickWeek(db, userId, now);
  const targets = unwrap(
    await db.from("recruiter_targets").select("*").eq("user_id", userId).eq("week", mondayOf(now)).is("skipped_at", null).order("pinned", { ascending: false }).order("roles", { ascending: false }),
    "list this week's companies",
  );
  const contacts = unwrap(
    await db.from("outreach").select(MEET_COLUMNS).eq("user_id", userId).eq("kind", "linkedin_contact").not("target_id", "is", null).neq("status", "skipped"),
    "list recruiters to meet",
  );
  const byTarget = new Map(contacts.map((c) => [c.target_id, c]));
  const picks = targets.map((t): MeetPick => ({
    targetId: t.id, company: t.company, roles: t.roles, best: t.best, applied: t.applied, pinned: t.pinned, searched: !!t.searched_at, contact: byTarget.get(t.id) ?? null,
  }));
  const accepted = contacts.filter((c) => c.status === "accepted").map((c) => ({ ...c, company: c.company ?? "" }));
  const done = await companiesDone(db, userId);
  const companies = (await companiesHiring(db, userId)).filter((c) => c.roles > 0 && !done.has(c.key)).length;
  return { on: settings.recruiters, perWeek: settings.recruiters_per_week, picks, accepted, companies };
}

/** Recruiters waiting on you: ones found to connect with, and ones who accepted. */
export function meetCount(r: Recruiters): number {
  return r.picks.filter((p) => p.contact?.status === "new" && !p.contact.runner_step).length + r.accepted.filter((c) => !c.runner_step).length;
}

async function meetContact(db: Db, userId: string, id: string): Promise<Row<"outreach">> {
  const row = maybe(await db.from("outreach").select("*").eq("user_id", userId).eq("kind", "linkedin_contact").eq("id", id).not("target_id", "is", null).maybeSingle(), "read recruiter");
  if (!row) throw new ValidationError("That recruiter is gone.");
  return row;
}

/** Asks the runner to fill in plain connection requests to these recruiters; returns how many it will. */
export async function connectRecruiters(db: Db, userId: string, contactIds: string[], now: Date = new Date()): Promise<number> {
  if (contactIds.length === 0) throw new ValidationError("Pick at least one.");
  let asked = 0;
  for (const id of [...new Set(contactIds)].slice(0, 50)) {
    const row = await meetContact(db, userId, id);
    if (row.status !== "new" || row.runner_step) continue;
    await actOnContact(db, userId, id, { action: "fill" }, now);
    asked++;
  }
  return asked;
}

/** Passes on a company this week (and the recruiter found there). */
export async function skipRecruiters(db: Db, userId: string, targetIds: string[], now: Date = new Date()): Promise<void> {
  if (targetIds.length === 0) throw new ValidationError("Pick at least one.");
  const ids = [...new Set(targetIds)].slice(0, 50);
  check(await db.from("recruiter_targets").update({ skipped_at: now.toISOString() }).eq("user_id", userId).in("id", ids), "skip companies");
  check(
    await db.from("outreach").update({ status: "skipped", runner_step: null, runner_step_at: null }).eq("user_id", userId).in("target_id", ids).in("status", ["new", "accepted"]),
    "skip recruiters",
  );
}

/** Asks the runner to fill in your hello to a recruiter who accepted (as you left it). */
export async function helloRecruiter(db: Db, userId: string, contactId: string, message: string, now: Date = new Date()): Promise<void> {
  const row = await meetContact(db, userId, contactId);
  if (row.status !== "accepted") throw new ValidationError("They haven't accepted your request yet.");
  await actOnContact(db, userId, contactId, { action: "edit", message }, now);
  await actOnContact(db, userId, contactId, { action: "fill" }, now);
}
