// Follow-ups: applications that heard nothing for a while (Settings' follow_up_days, up to FOLLOW_UP_UNTIL_DAYS)
// get one short note to the person outreach found on LinkedIn: a connection request with your follow-up note when
// you aren't connected, else a message. The runner fills it in on their profile, as outreach does; you press Send.
// Each application is followed up once (or you pass).
import type { Db, Row } from "@/server/db/types";
import { check, maybe, unwrap, ValidationError } from "@/server/core/errors";
import { loadProfileData } from "@/server/modules/profile/profile.repository";
import { totalYears } from "@/server/modules/profile/profile-data";
import {
  actOnContact,
  fillTemplate,
  firstName,
  FOLLOW_UP_UNTIL_DAYS,
  getOutreachSettings,
  MESSAGE_MAX,
  NOTE_MAX,
  noteFor,
  notesThisMonth,
  type ContactRole,
  type TemplateWords,
} from "./linkedin-outreach";

/** Statuses of a sent application that hasn't heard back. */
const QUIET = ["submitted", "confirmed", "no_reply"] as const;

const DAY = 86_400_000;

/** Who a follow-up goes to, as the lane shows them. */
export type FollowUpContact = {
  id: string;
  name: string;
  title: string | null;
  role: ContactRole;
  linkUrl: string | null;
  status: string;
  runnerStep: string | null;
  runnerNote: string | null;
  acceptedAt: string | null;
  messagedAt: string | null;
};

/** One application to follow up. */
export type FollowUp = {
  applicationId: string;
  title: string;
  company: string;
  status: string;
  /** Days since it was sent. */
  days: number;
  /** Who to reach, or null when nobody is found (yet). */
  contact: FollowUpContact | null;
  /** What goes to them: a connection request's note, a message, or nothing yet (waiting for them to accept, or nobody found). */
  kind: "note" | "message" | null;
  text: string;
  /** LinkedIn was looked at for this application (so nobody found means nobody fit). */
  searched: boolean;
};

/** The Follow up lane. */
export type FollowUps = {
  items: FollowUp[];
  /** Quiet ones past {@link FOLLOW_UP_UNTIL_DAYS}, left alone. */
  tooOld: number;
  /** Ones in the window whose posting closed, left out. */
  closed: number;
  outreachOn: boolean;
  notesLeft: number;
  afterDays: number;
};

type AppRow = { id: string; status: string; submitted_at: string | null; last_status_at: string; linkedin_searched_at: string | null; jobs: { title: string; company_name: string; closed_at: string | null } };

const contactOf = (c: Row<"outreach">): FollowUpContact => ({
  id: c.id, name: c.person_name ?? "them", title: c.person_title, role: (c.contact_role ?? "recruiter") as ContactRole, linkUrl: c.link_url,
  status: c.status, runnerStep: c.runner_step, runnerNote: c.runner_note, acceptedAt: c.accepted_at, messagedAt: c.messaged_at,
});

/** A contact you can follow up with now: not connected yet (a request), or connected (a message). */
const actionable = (status: string) => status === "new" || status === "accepted" || status === "messaged";

/** The applications to follow up now, who to reach for each and what to send them. */
export async function listFollowUps(db: Db, userId: string, now: Date): Promise<FollowUps> {
  const settings = await getOutreachSettings(db, userId);
  const afterDays = settings.follow_up_days;
  const apps = unwrap(
    await db
      .from("applications")
      .select("id, status, submitted_at, last_status_at, linkedin_searched_at, jobs!inner(title, company_name, closed_at)")
      .eq("user_id", userId)
      .in("status", [...QUIET])
      .is("follow_up", null),
    "list applications to follow up",
  ) as unknown as AppRow[];
  const daysOf = (a: AppRow) => Math.floor((now.getTime() - Date.parse(a.submitted_at ?? a.last_status_at)) / DAY);
  const inWindow = apps.filter((a) => daysOf(a) >= afterDays && daysOf(a) <= FOLLOW_UP_UNTIL_DAYS);
  const open = inWindow.filter((a) => !a.jobs.closed_at);
  const ids = open.map((a) => a.id);
  const contacts = ids.length
    ? unwrap(
        await db.from("outreach").select("*").eq("user_id", userId).eq("kind", "linkedin_contact").in("application_id", ids).not("status", "in", "(skipped,dismissed)"),
        "list contacts to follow up",
      )
    : [];

  const profile = await loadProfileData(db, userId);
  const myName = profile.profile.preferred_name || profile.profile.first_name || "";
  const years = String(Math.max(1, Math.round(totalYears(profile, now))));
  const items = open
    .map((a): FollowUp => {
      const days = daysOf(a);
      const mine = contacts
        .filter((c) => c.application_id === a.id)
        .sort((x, y) => Number(actionable(y.status)) - Number(actionable(x.status)) || (x.contact_role === "hiring_manager" ? -1 : 1) - (y.contact_role === "hiring_manager" ? -1 : 1));
      const c = mine[0];
      const base = { applicationId: a.id, title: a.jobs.title, company: a.jobs.company_name, status: a.status, days, searched: !!a.linkedin_searched_at };
      if (!c) return { ...base, contact: null, kind: null, text: "" };
      if (!actionable(c.status)) return { ...base, contact: contactOf(c), kind: null, text: "" };
      const kind = c.status === "new" ? "note" : "message";
      // A follow-up already written for them (or edited) stays; otherwise yours, filled in for them.
      const words: TemplateWords = { first_name: firstName(c.person_name ?? ""), role: a.jobs.title, company: a.jobs.company_name, years, my_name: myName, days: String(days) };
      const written = c.follow_up ? (kind === "note" ? c.draft : c.message_draft) : null;
      const text = written ?? (kind === "note" ? noteFor(settings.follow_up_note, words) : fillTemplate(settings.follow_up_message, words).slice(0, MESSAGE_MAX));
      return { ...base, contact: contactOf(c), kind, text };
    })
    // Ones you can act on first, the longest waiting first.
    .sort((x, y) => Number(!!y.kind) - Number(!!x.kind) || y.days - x.days);
  return {
    items,
    tooOld: apps.filter((a) => daysOf(a) > FOLLOW_UP_UNTIL_DAYS).length,
    closed: inWindow.length - open.length,
    outreachOn: settings.hiring_manager || settings.recruiter,
    notesLeft: (await notesThisMonth(db, userId, now)).left,
    afterDays,
  };
}

async function readContact(db: Db, userId: string, id: string): Promise<Row<"outreach">> {
  const row = maybe(await db.from("outreach").select("*").eq("user_id", userId).eq("kind", "linkedin_contact").eq("id", id).maybeSingle(), "read contact");
  if (!row?.application_id) throw new ValidationError("That person is gone.");
  return row;
}

/**
 * Asks the runner to fill in your follow-up to a contact (with the text as you left it): the request's note when
 * you aren't connected, else the message. Sending it records the follow-up on its application.
 */
export async function fillFollowUp(db: Db, userId: string, contactId: string, text: string, now: Date = new Date()): Promise<void> {
  const row = await readContact(db, userId, contactId);
  const words = text.trim();
  if (!words) throw new ValidationError("Write the follow-up.");
  if (row.status === "new") {
    if (words.length > NOTE_MAX) throw new ValidationError(`LinkedIn allows ${NOTE_MAX} characters in a note.`);
    check(await db.from("outreach").update({ draft: words, follow_up: true }).eq("id", row.id), "save follow-up note");
  } else if (row.status === "accepted" || row.status === "messaged") {
    // A second message goes the way the first did: as a message to someone who accepted.
    check(await db.from("outreach").update({ status: "accepted", message_draft: words.slice(0, MESSAGE_MAX), follow_up: true }).eq("id", row.id), "save follow-up message");
  } else {
    throw new ValidationError("They haven't accepted your request yet, so there's nothing to send them.");
  }
  await actOnContact(db, userId, row.id, { action: "fill" }, now);
}

/**
 * Marks an application followed up (you sent it yourself, to `contactId` when given) or passed over (skipped).
 */
export async function markFollowUp(db: Db, userId: string, applicationId: string, outcome: "sent" | "skipped", contactId?: string, now: Date = new Date()): Promise<void> {
  const at = now.toISOString();
  if (outcome === "sent" && contactId) {
    const row = await readContact(db, userId, contactId);
    if (row.application_id !== applicationId) throw new ValidationError("That person isn't about this application.");
    if (row.status === "messaged") check(await db.from("outreach").update({ messaged_at: at, follow_up: true, runner_step: null, runner_step_at: null }).eq("id", row.id), "save follow-up sent");
    else if (row.status === "new" || row.status === "accepted") {
      check(await db.from("outreach").update({ follow_up: true }).eq("id", row.id), "mark follow-up");
      await actOnContact(db, userId, row.id, { action: "sent" }, now);
    }
  }
  const done = unwrap(
    await db.from("applications").update({ follow_up: outcome, follow_up_at: at }).eq("id", applicationId).eq("user_id", userId).select("id"),
    "record follow-up",
  );
  if (done.length === 0) throw new ValidationError("That application is gone.");
}
