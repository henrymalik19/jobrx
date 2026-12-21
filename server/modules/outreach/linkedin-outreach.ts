// LinkedIn outreach after you apply. Once an application is sent, the apply runner looks on LinkedIn for the person
// the role likely reports to and a recruiter at the company (Claude picks them from the search results). Each one
// gets your connection request (with your note while you have notes left this month) and, once they've accepted,
// your message. The runner only fills these in on their profile: you press Send, in Chrome or from the app. Nobody
// is reached twice.
import { isPlaceholder, type PlaceholderKey } from "@/shared/outreach-placeholders";
import { z } from "zod";
import type { Db, Row } from "@/server/db/types";
import { check, maybe, unwrap, ValidationError } from "@/server/core/errors";
import type { StructuredCall } from "@/server/integrations/anthropic/claude";
import { notify } from "@/server/modules/notifications/in-app";
import { loadProfileData } from "@/server/modules/profile/profile.repository";
import { totalYears } from "@/server/modules/profile/profile-data";
import { getUserSetting, putUserSetting } from "@/server/modules/settings/settings.repository";
import { recordUsage } from "@/server/modules/usage/usage.service";
import { buildPeoplePickPrompt, peoplePickSchema, type PersonResult } from "./outreach-prompts";
import { SENT_STATUSES } from "./outreach.service";

/** A row of outreach. */
type OutreachRow = Row<"outreach">;

/** Who a contact is to the application. */
export type ContactRole = "hiring_manager" | "recruiter";

/** Connection notes LinkedIn allows a free account each month. */
export const FREE_NOTES_PER_MONTH = 5;
/** The longest connection note sent (LinkedIn's limit for free accounts). */
export const NOTE_MAX = 200;
/** The longest message sent once they've accepted. */
export const MESSAGE_MAX = 1000;
/** Applications looked up on LinkedIn a day, at most (each is two people searches). */
export const SEARCHES_PER_DAY = 8;
/** How recent a sent application is still worth reaching out about: as long as it can still be followed up. */
const RECENT_DAYS = 21;
/** How sure Claude must be about a person to reach them. */
const MIN_CONFIDENCE = 0.6;
/** How long a request filled in on their profile waits for Send before it's put back. */
export const WAIT_MS = 30 * 60_000;

/** The user setting that holds your outreach choices. */
export const OUTREACH_SETTING = "linkedin_outreach";
/** The user setting the runner writes when LinkedIn says you have no notes left: that month ("2026-12"). */
export const NOTES_OUT_SETTING = "linkedin_notes_out";

export const DEFAULT_NOTE = "Hi {first_name}, I just applied for the {role} role at {company}. I've spent {years} years building software and would love to connect. – {my_name}";
export const DEFAULT_MESSAGE = "Thanks for connecting, {first_name}. I applied for the {role} role at {company} and wanted to say hello. Happy to share more about my background if it helps. – {my_name}";
export const DEFAULT_FOLLOW_UP_NOTE = "Hi {first_name}, I applied for {role} at {company} {days} days ago and wanted to follow up. Happy to share more. – {my_name}";
export const DEFAULT_FOLLOW_UP_MESSAGE = "Hi {first_name}, following up on my application for the {role} role at {company}. I'd love to talk about how I could help the team. Thanks! – {my_name}";
export const DEFAULT_RECRUITER_MESSAGE = "Hi {first_name}, thanks for connecting! I'm a software engineer ({years} years) looking for my next role, and I saw {company} is hiring for {role}. I'd love to chat if I could be a fit. – {my_name}";
/** Recruiters to meet a week, by default and at most (LinkedIn allows about 100 requests a week). */
export const RECRUITERS_PER_WEEK = 10;
export const RECRUITERS_PER_WEEK_MAX = 30;
/** Follow up once an application has heard nothing for this many days (a setting)… */
export const FOLLOW_UP_DAYS = 7;
/** …and until this many: later, a follow-up rarely helps. */
export const FOLLOW_UP_UNTIL_DAYS = 21;
/** A shorter note for when yours runs past {@link NOTE_MAX} with someone's long name or title. */
const SHORT_NOTE = "Hi {first_name}, I just applied for the {role} role at {company} and would love to connect. – {my_name}";

/** Your outreach choices. */
export const outreachSettingsSchema = z.object({
  hiring_manager: z.boolean().default(false),
  recruiter: z.boolean().default(false),
  note: z.string().max(NOTE_MAX + 100).default(DEFAULT_NOTE),
  message: z.string().max(MESSAGE_MAX).default(DEFAULT_MESSAGE),
  follow_up_note: z.string().max(NOTE_MAX + 100).default(DEFAULT_FOLLOW_UP_NOTE),
  follow_up_message: z.string().max(MESSAGE_MAX).default(DEFAULT_FOLLOW_UP_MESSAGE),
  follow_up_days: z.number().int().min(3).max(FOLLOW_UP_UNTIL_DAYS - 1).default(FOLLOW_UP_DAYS),
  /** Recruiters to meet: find one recruiter a week at each of a few companies hiring for roles like yours. */
  recruiters: z.boolean().default(false),
  recruiters_per_week: z.number().int().min(1).max(RECRUITERS_PER_WEEK_MAX).default(RECRUITERS_PER_WEEK),
  recruiters_agencies: z.boolean().default(true),
  recruiters_always: z.array(z.string().max(120)).max(50).default([]),
  recruiters_never: z.array(z.string().max(120)).max(200).default([]),
  recruiter_message: z.string().max(MESSAGE_MAX).default(DEFAULT_RECRUITER_MESSAGE),
});
/** {@link outreachSettingsSchema}'s type. */
export type OutreachSettings = z.infer<typeof outreachSettingsSchema>;

/** Your outreach choices (off, with the default note and message, until you've saved them). */
export async function getOutreachSettings(db: Db, userId: string): Promise<OutreachSettings> {
  const parsed = outreachSettingsSchema.safeParse((await getUserSetting(db, userId, OUTREACH_SETTING)) ?? {});
  return parsed.success ? parsed.data : outreachSettingsSchema.parse({});
}

/** Saves your outreach choices. */
export async function saveOutreachSettings(db: Db, userId: string, given: z.input<typeof outreachSettingsSchema>): Promise<void> {
  // Follow-ups left out keep their defaults.
  const input: OutreachSettings = { ...outreachSettingsSchema.parse({}), ...Object.fromEntries(Object.entries(given).filter(([, v]) => v !== undefined)) };
  const note = input.note.trim();
  const message = input.message.trim();
  if (!note) throw new ValidationError("Write a connection note.");
  if (!message) throw new ValidationError("Write the message for once they accept.");
  if (note.length > NOTE_MAX + 100) throw new ValidationError(`Keep the note short: LinkedIn allows ${NOTE_MAX} characters once it's filled in.`);
  if (message.length > MESSAGE_MAX) throw new ValidationError(`Keep the message under ${MESSAGE_MAX} characters.`);
  const followUpNote = input.follow_up_note.trim();
  const followUpMessage = input.follow_up_message.trim();
  if (!followUpNote) throw new ValidationError("Write a follow-up note.");
  if (!followUpMessage) throw new ValidationError("Write the follow-up message.");
  if (followUpNote.length > NOTE_MAX + 100) throw new ValidationError(`Keep the follow-up note short: LinkedIn allows ${NOTE_MAX} characters once it's filled in.`);
  if (followUpMessage.length > MESSAGE_MAX) throw new ValidationError(`Keep the follow-up message under ${MESSAGE_MAX} characters.`);
  const days = Number(input.follow_up_days);
  if (!Number.isInteger(days) || days < 3 || days >= FOLLOW_UP_UNTIL_DAYS) throw new ValidationError(`Follow up after 3 to ${FOLLOW_UP_UNTIL_DAYS - 1} days.`);
  const perWeek = Number(input.recruiters_per_week);
  if (!Number.isInteger(perWeek) || perWeek < 1 || perWeek > RECRUITERS_PER_WEEK_MAX) throw new ValidationError(`Pick 1 to ${RECRUITERS_PER_WEEK_MAX} recruiters a week.`);
  const recruiterMessage = input.recruiter_message.trim();
  if (!recruiterMessage) throw new ValidationError("Write the message for recruiters once they accept.");
  if (recruiterMessage.length > MESSAGE_MAX) throw new ValidationError(`Keep the recruiter message under ${MESSAGE_MAX} characters.`);
  const companies = (list: string[]) => [...new Map(list.map((c) => c.trim().slice(0, 120)).filter(Boolean).map((c) => [companyKey(c), c])).values()];
  await putUserSetting(db, userId, OUTREACH_SETTING, {
    hiring_manager: input.hiring_manager, recruiter: input.recruiter, note, message,
    follow_up_note: followUpNote, follow_up_message: followUpMessage, follow_up_days: days,
    recruiters: input.recruiters, recruiters_per_week: perWeek, recruiters_agencies: input.recruiters_agencies,
    recruiters_always: companies(input.recruiters_always).slice(0, 50), recruiters_never: companies(input.recruiters_never).slice(0, 200),
    recruiter_message: recruiterMessage,
  });
}

/** A company's name as compared: trimmed, lowercased, spaces collapsed. */
export function companyKey(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, " ");
}

/** The words filled into a note or message: one for each placeholder in shared/outreach-placeholders. */
export type TemplateWords = Record<PlaceholderKey, string>;

/** A note or message with its {words} filled in (an unknown {word} is left as it is). */
export function fillTemplate(template: string, words: TemplateWords): string {
  return template.replace(/\{(\w+)\}/g, (all, key: string) => (isPlaceholder(key) ? words[key] : all)).replace(/[ \t]+/g, " ").trim();
}

/** Your note filled in for one person, within {@link NOTE_MAX}: the short note when yours runs over. */
export function noteFor(template: string, words: TemplateWords): string {
  const note = fillTemplate(template, words);
  if (note.length <= NOTE_MAX) return note;
  const short = fillTemplate(SHORT_NOTE, words);
  return short.length <= NOTE_MAX ? short : short.slice(0, NOTE_MAX - 1).replace(/\s+\S*$/, "") + "…";
}

/** A LinkedIn profile's id from its link ("dana-lee-123" from https://www.linkedin.com/in/Dana-Lee-123/?x=1), or null. */
export function personKey(url: string): string | null {
  const m = /^https?:\/\/(?:[a-z]{2,3}\.|www\.)?linkedin\.com\/in\/([^/?#]+)/i.exec(url.trim());
  if (!m) return null;
  try {
    return decodeURIComponent(m[1]).toLowerCase();
  } catch {
    return m[1].toLowerCase();
  }
}

/** A profile's plain link, from any link to it. */
export const profileUrl = (key: string) => `https://www.linkedin.com/in/${encodeURIComponent(key)}/`;

/** The first name in "Dana Lee", "Dr. Dana Lee, PhD" or "Dana (DJ) Lee". */
export function firstName(name: string): string {
  const words = name.replace(/\(.*?\)/g, " ").replace(/,.*$/, "").split(/\s+/).filter(Boolean);
  const first = words.find((w) => !/^(dr|mr|mrs|ms|mx)\.?$/i.test(w)) ?? words[0] ?? "";
  return first;
}

/** "2026-12" for a date (UTC): LinkedIn's notes are counted by month. */
export const monthOf = (d: Date) => d.toISOString().slice(0, 7);

/** Connection notes sent this month (UTC), and how many are left. */
export async function notesThisMonth(db: Db, userId: string, now: Date): Promise<{ used: number; left: number }> {
  const start = `${monthOf(now)}-01T00:00:00Z`;
  const { count, error } = await db.from("outreach").select("id", { count: "exact", head: true })
    .eq("user_id", userId).eq("kind", "linkedin_contact").eq("with_note", true).gte("sent_at", start);
  if (error) throw new Error(`count notes: ${error.message}`);
  const used = count ?? 0;
  const out = (await getUserSetting(db, userId, NOTES_OUT_SETTING)) === monthOf(now);
  return { used, left: out ? 0 : Math.max(0, FREE_NOTES_PER_MONTH - used) };
}

/** What the runner searches LinkedIn for, for one sent application. */
/** A LinkedIn people search for the runner: for a sent application's people, or a recruiter at a company picked (recruiters.ts). */
export type PeopleSearch = { applicationId?: string; targetId?: string; company: string; title: string; searches: { role: ContactRole; keywords: string }[] };

/** The manager to search for: engineering roles report to an engineering manager. */
const managerWords = (title: string) =>
  /engineer|developer|software|backend|back-end|frontend|front-end|full.?stack|platform|devops|sre|data|infrastructure|security|mobile|ios|android|ml\b|machine learning/i.test(title)
    ? "engineering manager"
    : "hiring manager";

/**
 * The next sent application to look for people about, or null: outreach is on, it was sent in the last
 * {@link RECENT_DAYS} days and not looked up yet, and fewer than {@link SEARCHES_PER_DAY} were looked up today.
 */
export async function nextPeopleSearch(db: Db, userId: string, now: Date): Promise<PeopleSearch | null> {
  const settings = await getOutreachSettings(db, userId);
  if (!settings.hiring_manager && !settings.recruiter) return null;
  const day = new Date(now.getTime() - 86_400_000).toISOString();
  // (Shared with recruiters to meet: their searches count too.)
  const [{ count }, { count: targets }] = await Promise.all([
    db.from("applications").select("id", { count: "exact", head: true }).eq("user_id", userId).gte("linkedin_searched_at", day),
    db.from("recruiter_targets").select("id", { count: "exact", head: true }).eq("user_id", userId).gte("searched_at", day),
  ]);
  if ((count ?? 0) + (targets ?? 0) >= SEARCHES_PER_DAY) return null;
  const app = maybe(
    await db
      .from("applications")
      .select("id, jobs!inner(title, company_name)")
      .eq("user_id", userId)
      .in("status", [...SENT_STATUSES])
      .is("linkedin_searched_at", null)
      .gte("submitted_at", new Date(now.getTime() - RECENT_DAYS * 86_400_000).toISOString())
      .order("submitted_at", { ascending: false })
      .limit(1)
      .maybeSingle(),
    "next application to look up on LinkedIn",
  );
  if (!app) return null;
  const job = app.jobs as unknown as { title: string; company_name: string };
  const searches: PeopleSearch["searches"] = [];
  if (settings.hiring_manager) searches.push({ role: "hiring_manager", keywords: `${job.company_name} ${managerWords(job.title)}` });
  if (settings.recruiter) searches.push({ role: "recruiter", keywords: `${job.company_name} recruiter` });
  return { applicationId: app.id, company: job.company_name, title: job.title, searches };
}

/** One result the runner read from a LinkedIn people search: their profile and the card's text. */
export type SearchResult = { role: ContactRole; url: string; text: string };

/**
 * Saves the people found for an application: Claude picks the likely hiring manager and a recruiter from the
 * search results, each gets your note and message filled in, and you're told. Anyone you've reached before is
 * left out. The application is marked looked up either way. Returns who was saved.
 */
export async function savePeople(
  deps: { db: Db; userId: string; call: StructuredCall; now?: () => Date },
  applicationId: string,
  results: SearchResult[],
): Promise<OutreachRow[]> {
  const { db, userId, now = () => new Date() } = deps;
  const app = maybe(
    await db.from("applications").select("id, status, submitted_at, last_status_at, linkedin_searched_at, jobs!inner(title, company_name, description_md)").eq("user_id", userId).eq("id", applicationId).maybeSingle(),
    "read application",
  );
  if (!app) throw new ValidationError("That application isn't yours or is gone.");
  if (app.linkedin_searched_at) return [];
  const markSearched = async () =>
    check(await db.from("applications").update({ linkedin_searched_at: now().toISOString() }).eq("id", applicationId), "mark looked up on LinkedIn");
  const job = app.jobs as unknown as { title: string; company_name: string; description_md: string | null };

  // One result per profile; people you've reached before are never picked again.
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
    return [];
  }

  const indexed: PersonResult[] = candidates.map((c, index) => ({ index, search: c.role, text: c.text }));
  const res = await deps.call({
    ...buildPeoplePickPrompt({ posting: { title: job.title, company: job.company_name, text: job.description_md ?? "" }, results: indexed }),
    schema: peoplePickSchema,
    maxTokens: 800,
    effort: "low",
  });
  await recordUsage(db, userId, { purpose: "linkedin_people", model: res.model, usage: res.usage });
  if (!res.output) throw new Error("Claude couldn't pick from the results");

  const settings = await getOutreachSettings(db, userId);
  const profile = await loadProfileData(db, userId);
  const myName = profile.profile.preferred_name || profile.profile.first_name || "";
  const years = String(Math.max(1, Math.round(totalYears(profile, now()))));
  // Found once it has heard nothing for a while: what they get is your follow-up.
  const days = Math.floor((now().getTime() - Date.parse(app.submitted_at ?? app.last_status_at)) / 86_400_000);
  const followUp = days >= settings.follow_up_days;
  const picked = new Set<number>();
  const rows = (["hiring_manager", "recruiter"] as const).flatMap((role) => {
    const pick = res.output![role];
    if (!settings[role] || pick.index == null || pick.confidence < MIN_CONFIDENCE || picked.has(pick.index)) return [];
    const person = candidates[pick.index];
    if (!person) return [];
    picked.add(pick.index);
    const name = pick.name.trim().slice(0, 120) || person.text.split("\n")[0].trim().slice(0, 120);
    const words: TemplateWords = { first_name: firstName(name), role: job.title, company: job.company_name, years, my_name: myName, days: String(days) };
    return [{
      user_id: userId,
      kind: "linkedin_contact",
      application_id: applicationId,
      contact_role: role,
      company: job.company_name,
      subject: job.title,
      person_name: name,
      person_title: pick.title.trim().slice(0, 200) || null,
      person_key: person.key,
      link_url: profileUrl(person.key),
      reason: pick.reason.trim().slice(0, 300) || null,
      draft: noteFor(followUp ? settings.follow_up_note : settings.note, words),
      message_draft: fillTemplate(followUp ? settings.follow_up_message : settings.message, words).slice(0, MESSAGE_MAX),
      follow_up: followUp,
      status: "new",
    }];
  });
  const saved = rows.length ? unwrap(await db.from("outreach").insert(rows).select("*"), "save people to reach") : [];
  await markSearched();
  if (saved.length) {
    await notify(db, userId, {
      kind: "linkedin_outreach",
      title: `${saved.length === 1 ? "Someone" : `${saved.length} people`} to reach at ${job.company_name}`,
      body: saved.map((r) => `${r.person_name} (${r.contact_role === "recruiter" ? "recruiter" : "hiring manager"})`).join(", "),
      href: `/app/applications/${applicationId}`,
      applicationId,
      dedupeKey: `linkedin_people:${applicationId}`,
    });
  }
  return saved;
}

/** A contact as the app and the runner see it. */
export type LinkedInContact = Pick<
  OutreachRow,
  | "id" | "application_id" | "contact_role" | "company" | "subject" | "person_name" | "person_title" | "link_url" | "reason"
  | "draft" | "message_draft" | "with_note" | "status" | "sent_at" | "accepted_at" | "messaged_at" | "runner_step" | "runner_step_at" | "runner_note"
>;
const CONTACT_COLUMNS =
  "id, application_id, contact_role, company, subject, person_name, person_title, link_url, reason, draft, message_draft, with_note, status, sent_at, accepted_at, messaged_at, runner_step, runner_step_at, runner_note";

/** An application's people on LinkedIn: the hiring manager first. */
export async function listApplicationContacts(db: Db, userId: string, applicationId: string): Promise<LinkedInContact[]> {
  const rows = unwrap(
    await db.from("outreach").select(CONTACT_COLUMNS).eq("user_id", userId).eq("kind", "linkedin_contact").eq("application_id", applicationId).order("contact_role"),
    "list LinkedIn contacts",
  );
  return rows as LinkedInContact[];
}

/** What's waiting on you: requests to send, messages to send once accepted, and ones filled in waiting for Send. Follow-ups are on their own lane. */
export async function listContactsToSend(db: Db, userId: string): Promise<LinkedInContact[]> {
  const rows = unwrap(
    await db.from("outreach").select(CONTACT_COLUMNS).eq("user_id", userId).eq("kind", "linkedin_contact").in("status", ["new", "accepted"]).eq("follow_up", false).is("target_id", null).order("created_at", { ascending: false }).limit(50),
    "list LinkedIn outreach to send",
  );
  return rows as LinkedInContact[];
}

/** What you can do with a contact from the app. */
export type ContactAction =
  | { action: "fill" | "send" | "cancel" | "skip" | "accepted" | "sent" }
  | { action: "edit"; note?: string; message?: string };

async function readContact(db: Db, userId: string, id: string): Promise<OutreachRow> {
  const row = maybe(await db.from("outreach").select("*").eq("user_id", userId).eq("kind", "linkedin_contact").eq("id", id).maybeSingle(), "read contact");
  if (!row) throw new ValidationError("That person is gone.");
  return row;
}

/**
 * Does what you asked with a contact: fill (the runner fills in the request, or the message once they've
 * accepted), send (the runner presses Send on what it filled in), cancel, skip, accepted or sent (you did it
 * yourself), edit the note or message.
 */
export async function actOnContact(db: Db, userId: string, id: string, change: ContactAction, now: Date = new Date()): Promise<void> {
  const row = await readContact(db, userId, id);
  const at = now.toISOString();
  let update: Partial<OutreachRow>;
  switch (change.action) {
    case "fill": {
      if (row.status !== "new" && row.status !== "accepted") throw new ValidationError("There's nothing to send them right now.");
      if (row.runner_step) throw new ValidationError("The runner is already on it.");
      // A request goes with your note while you have notes left this month.
      const withNote = row.status === "new" ? !!row.draft && (await notesThisMonth(db, userId, now)).left > 0 : row.with_note;
      update = { runner_step: "fill", runner_step_at: at, runner_note: null, with_note: withNote };
      break;
    }
    case "send":
      if (row.runner_step !== "waiting_for_you") throw new ValidationError("It isn't filled in yet: the runner fills it in first.");
      update = { runner_step: "send", runner_step_at: at };
      break;
    case "cancel":
      update = { runner_step: null, runner_step_at: null };
      break;
    case "skip":
      update = { status: "skipped", runner_step: null, runner_step_at: null };
      break;
    case "accepted":
      if (row.status !== "requested") throw new ValidationError("Send the connection request first.");
      update = { status: "accepted", accepted_at: at };
      break;
    case "sent":
      update = row.status === "accepted" ? { status: "messaged", messaged_at: at, runner_step: null } : { status: "requested", sent_at: at, runner_step: null };
      break;
    case "edit": {
      update = {};
      if (change.note != null) {
        const note = change.note.trim();
        if (note.length > NOTE_MAX) throw new ValidationError(`LinkedIn allows ${NOTE_MAX} characters in a note.`);
        update.draft = note || null;
      }
      if (change.message != null) {
        const message = change.message.trim();
        if (!message) throw new ValidationError("Write the message.");
        update.message_draft = message.slice(0, MESSAGE_MAX);
      }
      break;
    }
  }
  check(await db.from("outreach").update(update).eq("id", id).eq("user_id", userId), "update contact");
  if (change.action === "sent") await recordFollowUp(db, row, at);
}

/** A follow-up that went out: its application is followed up. */
async function recordFollowUp(db: Db, row: OutreachRow, at: string): Promise<void> {
  if (!row.follow_up || !row.application_id) return;
  check(
    await db.from("applications").update({ follow_up: "sent", follow_up_at: at }).eq("id", row.application_id).eq("user_id", row.user_id),
    "record follow-up",
  );
}

// ---- The runner's side ----

/** A contact the runner works on: what to fill in and where. */
export type RunnerContact = Pick<OutreachRow, "id" | "status" | "person_name" | "company" | "link_url" | "draft" | "message_draft" | "with_note" | "runner_step" | "runner_step_at">;

/** Contacts asked of the runner: to fill in (fill) or to send (send), and ones it has waiting. */
export async function runnerContacts(db: Db, userId: string): Promise<RunnerContact[]> {
  return unwrap(
    await db.from("outreach")
      .select("id, status, person_name, company, link_url, draft, message_draft, with_note, runner_step, runner_step_at")
      .eq("user_id", userId).eq("kind", "linkedin_contact").not("runner_step", "is", null),
    "list contacts for the runner",
  );
}

/** Takes a contact to fill in for this runner; false when another runner took it first (or it was cancelled). */
export async function claimContact(db: Db, id: string, now: Date): Promise<boolean> {
  const rows = unwrap(
    await db.from("outreach").update({ runner_step: "filling", runner_step_at: now.toISOString() }).eq("id", id).eq("runner_step", "fill").select("id"),
    "claim contact",
  );
  return rows.length > 0;
}

/** What became of a contact the runner had open. */
export type ContactOutcome =
  | { kind: "waiting" }
  | { kind: "sent"; withNote: boolean }
  | { kind: "back"; note: string | null }
  | { kind: "already"; status: "requested" | "accepted" };

/** Saves what became of a contact the runner had open. */
export async function contactOutcome(db: Db, userId: string, id: string, outcome: ContactOutcome, now: Date): Promise<void> {
  const at = now.toISOString();
  const row = await readContact(db, userId, id);
  let update: Partial<OutreachRow>;
  if (outcome.kind === "waiting") update = { runner_step: "waiting_for_you", runner_step_at: at, runner_note: null };
  else if (outcome.kind === "back") update = { runner_step: null, runner_step_at: null, runner_note: outcome.note };
  else if (outcome.kind === "already") {
    update = outcome.status === "accepted"
      ? { status: "accepted", accepted_at: row.accepted_at ?? at, runner_step: null, runner_step_at: null, runner_note: "You're already connected." }
      : { status: "requested", sent_at: row.sent_at ?? at, runner_step: null, runner_step_at: null, runner_note: "A request to them was already waiting." };
  } else if (row.status === "accepted") update = { status: "messaged", messaged_at: at, runner_step: null, runner_step_at: null, runner_note: null };
  else update = { status: "requested", sent_at: at, with_note: outcome.withNote, runner_step: null, runner_step_at: null, runner_note: null };
  check(await db.from("outreach").update(update).eq("id", id).eq("user_id", userId), "save contact outcome");
  if (outcome.kind === "sent") await recordFollowUp(db, row, at);
}

/** The runner's side: LinkedIn said you have no notes left this month. */
export async function notesRunOut(db: Db, userId: string, now: Date): Promise<void> {
  await putUserSetting(db, userId, NOTES_OUT_SETTING, monthOf(now));
}

/** Whether there are requests sent whose acceptance the runner should look for. */
export async function hasPendingRequests(db: Db, userId: string): Promise<boolean> {
  const { count } = await db.from("outreach").select("id", { count: "exact", head: true }).eq("user_id", userId).eq("kind", "linkedin_contact").eq("status", "requested");
  return (count ?? 0) > 0;
}

/**
 * Marks accepted the requests to people now among your connections (the profile links on LinkedIn's
 * connections page), and tells you their message is ready. Returns how many.
 */
export async function markAccepted(db: Db, userId: string, connectionUrls: string[], now: Date): Promise<number> {
  const keys = [...new Set(connectionUrls.map(personKey).filter((k): k is string => !!k))];
  if (keys.length === 0) return 0;
  const rows = unwrap(
    await db.from("outreach").update({ status: "accepted", accepted_at: now.toISOString() })
      .eq("user_id", userId).eq("kind", "linkedin_contact").eq("status", "requested").in("person_key", keys)
      .select("id, application_id, target_id, person_name, company"),
    "mark requests accepted",
  );
  for (const r of rows) {
    await notify(db, userId, {
      kind: "linkedin_outreach",
      title: `${r.person_name ?? "Someone"} accepted your request`,
      body: r.target_id ? `Your hello to them at ${r.company ?? "their company"} is ready to send.` : `Your message to them about ${r.company ?? "the job"} is ready to send.`,
      href: r.application_id ? `/app/applications/${r.application_id}` : r.target_id ? "/app/todo?tab=meet" : "/app/todo",
      applicationId: r.application_id ?? undefined,
      dedupeKey: `linkedin_accepted:${r.id}`,
    });
  }
  return rows.length;
}
