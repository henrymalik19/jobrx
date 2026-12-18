// Outreach: recruiters' LinkedIn messages (saved by email tracking, with a drafted reply and the job they're about)
// and notes to an application's hiring manager (drafted when you ask, with a follow-up reminder once you've sent
// one). Jobrx drafts; the user sends, on LinkedIn or by email.
import type { Db, Row } from "@/server/db/types";
import { check, maybe, unwrap } from "@/server/core/errors";
import { ValidationError } from "@/server/core/errors";
import type { StructuredCall } from "@/server/integrations/anthropic/claude";
import type { InboxMail } from "@/server/integrations/email/inbox";
import * as companies from "@/server/modules/companies/companies.repository";
import { notify } from "@/server/modules/notifications/in-app";
import { loadProfileData } from "@/server/modules/profile/profile.repository";
import { profileLines } from "@/server/modules/profile/profile-data";
import { recordUsage } from "@/server/modules/usage/usage.service";
import { postingLink, postingRef, readInmail } from "./linkedin-message";
import { buildHiringManagerPrompt, buildRecruiterReplyPrompt, fitNote, hiringManagerSchema, recruiterReadSchema } from "./outreach-prompts";

/** A row of outreach. */
export type OutreachRow = Row<"outreach">;

/** Days after you mark a note to a hiring manager sent that To do reminds you to follow up. */
export const FOLLOW_UP_DAYS = 5;
/** How long a recruiter's message you answered or set aside stays out of To do's count (it's still listed). */
const RECENT_DAYS = 30;

/** The candidate as the prompts see them: their reviewed facts and first name. */
async function candidate(db: Db, userId: string, now: Date): Promise<{ facts: string[]; firstName: string | null }> {
  const data = await loadProfileData(db, userId);
  return {
    facts: profileLines(data, now).map((l) => l.fact),
    firstName: data.profile.preferred_name || data.profile.first_name || null,
  };
}

/** What saving a recruiter's message needs: the user's db, the server's (to follow a board), and Claude. */
export type RecruiterMessageDeps = {
  db: Db;
  /** Writes the shared company list (follows a posting's board); the service role. */
  catalog: Db;
  userId: string;
  call: StructuredCall;
  now?: () => Date;
};

/**
 * Saves a recruiter's LinkedIn message from LinkedIn's email about it: Claude reads what job it's about and drafts
 * a reply. A posting on a board Jobrx reads is linked to its job, and its board followed so the job is found if it
 * isn't yet. Returns "saved", "not_a_job" (networking, an ad) or "seen", or "failed" when Claude couldn't read it
 * (tracking reads the email again next run).
 */
export async function saveRecruiterMessage(deps: RecruiterMessageDeps, mail: InboxMail): Promise<"saved" | "not_a_job" | "seen" | "failed"> {
  const { db, userId, now = () => new Date() } = deps;
  const message = readInmail(mail);
  if (!message) return "not_a_job";
  const { data: existing } = await db.from("outreach").select("id").eq("user_id", userId).eq("message_id", mail.messageId).maybeSingle();
  if (existing) return "seen";

  const res = await deps.call({ ...buildRecruiterReplyPrompt({ ...(await candidate(db, userId, now())), message }), schema: recruiterReadSchema, maxTokens: 1500, effort: "low" });
  await recordUsage(db, userId, { purpose: "recruiter_reply", model: res.model, usage: res.usage });
  if (!res.output) return "failed";
  if (!res.output.about_a_job) return "not_a_job";

  const posting = postingLink(message.links);
  const ref = posting ? postingRef(posting) : null;
  let jobId: string | null = ref ? await boardJobId(db, ref) : null;
  if (ref && !jobId) {
    // Discovery reads the board on its next run and finds the job (if your title filter keeps it).
    const company = res.output.company ?? ref.board_token;
    const id = await companies.ensureCompany(deps.catalog, { name: company, ats: ref.ats, board_token: ref.board_token });
    await companies.followCompanies(deps.catalog, userId, [id]);
    jobId = null;
  }
  const { error } = await db.from("outreach").insert({
    user_id: userId,
    kind: "recruiter_message",
    message_id: mail.messageId,
    person_name: message.person.slice(0, 200),
    person_title: res.output.sender_title?.slice(0, 200) ?? null,
    company: res.output.company?.slice(0, 200) ?? null,
    subject: res.output.role?.slice(0, 300) ?? message.subject.slice(0, 300),
    message: message.text,
    link_url: message.threadUrl,
    posting_url: posting,
    reason: res.output.summary.slice(0, 500),
    draft: res.output.reply.slice(0, 2000),
    job_id: jobId,
    created_at: mail.receivedAt.toISOString(),
  });
  // Saved by a run at the same time: once is enough.
  if (error && error.code !== "23505") throw new Error(`save recruiter message: ${error.message}`);
  if (!error) {
    await notify(db, userId, {
      kind: "recruiter_message",
      title: `${message.person} messaged you on LinkedIn${res.output.company ? ` about ${res.output.company}` : ""}`,
      body: res.output.summary,
      href: "/app/todo?tab=recruiters",
      dedupeKey: `inmail:${mail.messageId}`,
    });
  }
  return error ? "seen" : "saved";
}

/** The job a board posting is, when Jobrx has found it. */
async function boardJobId(db: Db, ref: { ats: string; external_id: string }): Promise<string | null> {
  const { data } = await db.from("jobs").select("id").eq("source", ref.ats).eq("external_id", ref.external_id).maybeSingle();
  return data?.id ?? null;
}

/** A recruiter's message as To do shows it, with its job when Jobrx has it. */
export type RecruiterMessage = Pick<OutreachRow, "id" | "person_name" | "person_title" | "company" | "subject" | "message" | "link_url" | "posting_url" | "reason" | "draft" | "status" | "wanted" | "created_at"> & {
  job: {
    id: string;
    title: string;
    company: string;
    location: string | null;
    salaryMin: number | null;
    salaryMax: number | null;
    salaryCurrency: string | null;
    score: number | null;
    application: { id: string; status: string; applyNote: string | null } | null;
  } | null;
};

/**
 * A user's recruiter messages for To do, newest first: new ones, and ones you answered or set aside in the last
 * {@link RECENT_DAYS} days. A message whose posting Jobrx has found since is linked to its job here.
 */
export async function listRecruiterMessages(db: Db, userId: string, now: Date = new Date()): Promise<RecruiterMessage[]> {
  const since = new Date(now.getTime() - RECENT_DAYS * 86_400_000).toISOString();
  const rows = unwrap(
    await db
      .from("outreach")
      .select("id, person_name, person_title, company, subject, message, link_url, posting_url, reason, draft, status, wanted, created_at, job_id")
      .eq("user_id", userId)
      .eq("kind", "recruiter_message")
      .or(`status.eq.new,updated_at.gte.${since}`)
      .order("created_at", { ascending: false })
      .limit(50),
    "list recruiter messages",
  );
  // Postings found since the message came.
  for (const r of rows) {
    const ref = r.job_id || !r.posting_url ? null : postingRef(r.posting_url);
    const found = ref ? await boardJobId(db, ref) : null;
    if (found) {
      r.job_id = found;
      check(await db.from("outreach").update({ job_id: found }).eq("id", r.id), "link recruiter message to its job");
    }
  }
  const jobIds = rows.flatMap((r) => r.job_id ?? []);
  const jobs = jobIds.length
    ? unwrap(
        await db
          .from("jobs")
          .select("id, title, company_name, location, salary_min, salary_max, salary_currency, matches(score, status, user_id), applications(id, status, apply_note, user_id)")
          .in("id", jobIds)
          .eq("matches.user_id", userId)
          .eq("applications.user_id", userId),
        "list recruiter message jobs",
      )
    : [];
  const byId = new Map(jobs.map((j) => [j.id, j]));
  return rows.map(({ job_id, ...r }) => {
    const j = job_id ? byId.get(job_id) : undefined;
    const app = j?.applications[0];
    const match = j?.matches[0];
    return {
      ...r,
      job: j
        ? {
            id: j.id, title: j.title, company: j.company_name, location: j.location,
            salaryMin: j.salary_min, salaryMax: j.salary_max, salaryCurrency: j.salary_currency,
            score: match?.status === "scored" ? match.score : null,
            application: app ? { id: app.id, status: app.status, applyNote: app.apply_note } : null,
          }
        : null,
    };
  });
}

/** Whether a recruiter's message waits on you: not answered or set aside, or its job's application wants a decision. */
export function messageWaiting(m: RecruiterMessage): boolean {
  const app = m.job?.application;
  if (app) return app.status === "queued" || app.status === "needs_input" || (app.status === "manual" && app.applyNote == null);
  return m.status === "new";
}

/** Marks a recruiter's message replied or not for you, or asks for an application to its job (prepared whatever its score). */
export async function setRecruiterMessage(db: Db, userId: string, id: string, action: "replied" | "dismissed" | "want"): Promise<void> {
  const change = action === "want" ? { wanted: true } : { status: action };
  const rows = unwrap(
    await db.from("outreach").update(change).eq("user_id", userId).eq("kind", "recruiter_message").eq("id", id).select("id, job_id"),
    "update recruiter message",
  );
  if (rows.length === 0) throw new ValidationError("That message isn't yours or is gone.");
  if (action === "want" && !rows[0].job_id) throw new ValidationError("Jobrx hasn't found its posting yet.");
}

/** The jobs of recruiters' messages you asked to apply to (prepare makes their applications, whatever their score). */
export async function wantedMessageJobIds(db: Db, userId: string): Promise<string[]> {
  const rows = unwrap(
    await db.from("outreach").select("job_id").eq("user_id", userId).eq("kind", "recruiter_message").eq("wanted", true).not("job_id", "is", null),
    "list wanted recruiter jobs",
  );
  return rows.flatMap((r) => r.job_id ?? []);
}

/** Application statuses after it was sent, when reaching the hiring manager makes sense. */
export const SENT_STATUSES = ["submitted", "confirmed", "responded", "interviewing", "no_reply"] as const;

/** An application's hiring-manager outreach, or null before you've asked for one. */
export async function getHiringManager(db: Db, userId: string, applicationId: string): Promise<OutreachRow | null> {
  return maybe(
    await db.from("outreach").select("*").eq("user_id", userId).eq("kind", "hiring_manager").eq("application_id", applicationId).maybeSingle(),
    "read hiring manager outreach",
  );
}

/**
 * Drafts who to reach about one of your sent applications and the note and email to them, from its posting and
 * your profile. Drafting again replaces the draft (and anyone you'd named) and starts over.
 */
export async function draftHiringManager(deps: { db: Db; userId: string; call: StructuredCall; now?: () => Date }, applicationId: string): Promise<OutreachRow> {
  const { db, userId, now = () => new Date() } = deps;
  const app = unwrap(
    await db.from("applications").select("id, status, jobs!inner(title, company_name, description_md)").eq("user_id", userId).eq("id", applicationId).maybeSingle(),
    "read application",
  );
  if (!app) throw new ValidationError("That application isn't yours or is gone.");
  if (!(SENT_STATUSES as readonly string[]).includes(app.status)) throw new ValidationError("Reach out once the application is sent.");
  const job = app.jobs as unknown as { title: string; company_name: string; description_md: string | null };
  const res = await deps.call({
    ...buildHiringManagerPrompt({ ...(await candidate(db, userId, now())), posting: { title: job.title, company: job.company_name, text: job.description_md ?? "" } }),
    schema: hiringManagerSchema,
    maxTokens: 2000,
    effort: "low",
  });
  await recordUsage(db, userId, { purpose: "hiring_manager", model: res.model, usage: res.usage });
  if (!res.output) throw new ValidationError("Claude couldn't draft it just now. Try again.");
  const row = {
    user_id: userId,
    kind: "hiring_manager",
    application_id: applicationId,
    company: job.company_name,
    subject: job.title,
    target: res.output.target.slice(0, 200),
    reason: res.output.reason.slice(0, 500),
    draft: fitNote(res.output.note),
    draft_email: res.output.email.slice(0, 3000),
    person_name: null,
    link_url: null,
    status: "new",
    sent_at: null,
    follow_up_at: null,
    reminded_at: null,
  };
  // (Its one-per-application index is partial, which an upsert can't name.)
  const existing = await getHiringManager(db, userId, applicationId);
  return existing
    ? unwrap(await db.from("outreach").update(row).eq("id", existing.id).select("*").single(), "save hiring manager draft")
    : unwrap(await db.from("outreach").insert(row).select("*").single(), "save hiring manager draft");
}

/** What you can change on a hiring-manager outreach. */
export type HiringManagerChange =
  | { action: "person"; name: string; url: string }
  | { action: "sent" | "answered" | "skipped" | "reopen" };

/** Names who you found, or marks the note sent (a follow-up reminder in {@link FOLLOW_UP_DAYS} days), answered, skipped or open again. */
export async function updateHiringManager(db: Db, userId: string, applicationId: string, change: HiringManagerChange, now: Date = new Date()): Promise<void> {
  let update: Partial<OutreachRow>;
  if (change.action === "person") {
    const url = change.url.trim();
    if (url && !/^https:\/\/([a-z]+\.)?linkedin\.com\/in\//i.test(url)) throw new ValidationError("Paste their LinkedIn profile link (linkedin.com/in/...).");
    update = { person_name: change.name.trim().slice(0, 200) || null, link_url: url || null };
  } else if (change.action === "sent") {
    update = { status: "sent", sent_at: now.toISOString(), follow_up_at: new Date(now.getTime() + FOLLOW_UP_DAYS * 86_400_000).toISOString(), reminded_at: null };
  } else if (change.action === "reopen") {
    update = { status: "new", sent_at: null, follow_up_at: null, reminded_at: null };
  } else {
    update = { status: change.action, follow_up_at: null };
  }
  const rows = unwrap(
    await db.from("outreach").update(update).eq("user_id", userId).eq("kind", "hiring_manager").eq("application_id", applicationId).select("id"),
    "update hiring manager outreach",
  );
  if (rows.length === 0) throw new ValidationError("Draft the note first.");
}

/** Reminds you (a notification) to follow up with hiring managers you wrote to who haven't answered; returns how many. */
export async function remindFollowUps(db: Db, userId: string, now: Date = new Date()): Promise<number> {
  const due = unwrap(
    await db
      .from("outreach")
      .select("id, application_id, company, person_name")
      .eq("user_id", userId)
      .eq("kind", "hiring_manager")
      .eq("status", "sent")
      .is("reminded_at", null)
      .lte("follow_up_at", now.toISOString()),
    "list follow-ups",
  );
  for (const r of due) {
    await notify(db, userId, {
      kind: "follow_up",
      title: `Follow up with ${r.person_name ?? "the hiring manager"} at ${r.company ?? "the company"}`,
      body: `No answer ${FOLLOW_UP_DAYS} days after your note. A short follow-up often gets one.`,
      href: `/app/applications/${r.application_id}`,
      applicationId: r.application_id,
      dedupeKey: `follow_up:${r.id}`,
    });
    check(await db.from("outreach").update({ reminded_at: now.toISOString() }).eq("id", r.id), "mark follow-up reminded");
  }
  return due.length;
}
