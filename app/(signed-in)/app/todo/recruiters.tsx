import Link from "next/link";
import { ExternalLink, MessageSquare } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { paraformListUrl } from "@/server/integrations/ats/paraform";
import type { Outreach, OutreachRole } from "@/server/modules/discovery/paraform-lists";
import { ago, formatSalary } from "@/shared/format";
import { statusInfo, TONE_BADGE } from "../../_components/status";
import { QuickDecide } from "./quick-decide";
import { RoleChoice } from "./role-choice";
import { MessageActions } from "./message-actions";
import type { RecruiterMessage } from "@/server/modules/outreach/outreach.service";
import { cn } from "@/shared/cn";

/** How many answers a role's card shows before "and N more". */
const ANSWERS_SHOWN = 4;

const roleName = (r: OutreachRole) => `${r.title} at ${r.company}`;

/** The score, or what stands in for it before matching has scored the role. */
function Score({ role }: { role: OutreachRole }) {
  if (role.score != null) return <Badge className="tabular-nums">{role.score}</Badge>;
  if (role.filtered) return <Badge className={TONE_BADGE.muted} title={role.filtered}>Outside your filters</Badge>;
  return <Badge className={TONE_BADGE.muted}>Not scored yet</Badge>;
}

/** Where a recruiter's role stands, and what you can do about it from here. */
function RoleState({ role }: { role: OutreachRole }) {
  const app = role.application;
  if (!app) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-sm text-muted-foreground">Its answers are drafted on the next run, whatever its score.</span>
        <RoleChoice roleId={role.roleId} role={roleName(role)} dismiss />
      </div>
    );
  }
  const status = statusInfo(app.status);
  const reviewable = app.status === "queued" || (app.status === "manual" && app.applyNote == null);
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <span className="flex items-center gap-2 text-sm">
        <Badge className={TONE_BADGE[status.tone]}>{status.label}</Badge>
        <Link href={`/app/applications/${app.id}`} className="text-muted-foreground hover:underline">
          {app.status === "needs_input" ? "Answer its questions" : "Open the application"}
        </Link>
      </span>
      {(reviewable || app.status === "needs_input") && <QuickDecide applicationId={app.id} job={roleName(role)} canApprove={reviewable} />}
    </div>
  );
}

/** One role the recruiter sent you: the job, its score, the drafted answers, and Approve. */
function RoleCard({ role }: { role: OutreachRole }) {
  const salary = formatSalary(role.salaryMin, role.salaryMax, role.salaryCurrency);
  return (
    <li className="flex flex-col gap-3 rounded-lg border p-4" aria-label={roleName(role)}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <p className="font-medium">{role.title}</p>
          <p className="text-sm text-muted-foreground">{[role.company, role.location, salary].filter(Boolean).join(" · ")}</p>
        </div>
        <Score role={role} />
      </div>
      {role.answers.length > 0 && (
        <dl className="flex flex-col gap-2 border-t pt-3 text-sm">
          {role.answers.slice(0, ANSWERS_SHOWN).map((a) => (
            <div key={a.question}>
              <dt className="text-muted-foreground">{a.question}</dt>
              <dd className="line-clamp-2">{a.answer}</dd>
            </div>
          ))}
          {role.answers.length > ANSWERS_SHOWN && <p className="text-muted-foreground">and {role.answers.length - ANSWERS_SHOWN} more on the application</p>}
        </dl>
      )}
      <RoleState role={role} />
    </li>
  );
}

/** Where a message's application stands, when it has one. */
function MessageApplication({ app, job }: { app: NonNullable<NonNullable<RecruiterMessage["job"]>["application"]>; job: string }) {
  const status = statusInfo(app.status);
  const reviewable = app.status === "queued" || (app.status === "manual" && app.applyNote == null);
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <span className="flex items-center gap-2 text-sm">
        <Badge className={TONE_BADGE[status.tone]}>{status.label}</Badge>
        <Link href={`/app/applications/${app.id}`} className="text-muted-foreground hover:underline">
          {app.status === "needs_input" ? "Answer its questions" : "Open the application"}
        </Link>
      </span>
      {(reviewable || app.status === "needs_input") && <QuickDecide applicationId={app.id} job={job} canApprove={reviewable} />}
    </div>
  );
}

/** A recruiter's LinkedIn message: who and what, the job when Jobrx has it, and the reply Claude drafted. */
function MessageCard({ message: m, now }: { message: RecruiterMessage; now: Date }) {
  const who = `${m.person_name ?? "A recruiter"}${m.company ? ` about ${m.company}` : ""}`;
  const job = m.job;
  const open = m.status === "new";
  return (
    <Card className={cn("shrink-0", !open && "opacity-70")} aria-label={`LinkedIn message from ${who}`}>
      <CardHeader>
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <CardTitle className="text-base">
              {m.person_name ?? "A recruiter"}
              {m.person_title && <span className="font-normal text-muted-foreground"> · {m.person_title}</span>}
            </CardTitle>
            <CardDescription className="flex flex-wrap items-center gap-x-2">
              <span className="inline-flex items-center gap-1"><MessageSquare className="size-3.5" aria-hidden /> LinkedIn message</span>
              <span>{ago(m.created_at, now)}</span>
            </CardDescription>
          </div>
          {m.status === "replied" ? (
            <Badge className={TONE_BADGE.success}>Replied</Badge>
          ) : m.status === "dismissed" ? (
            <Badge className={TONE_BADGE.muted}>Not for me</Badge>
          ) : job ? (
            <Badge className={TONE_BADGE.info}>Role found</Badge>
          ) : m.posting_url ? (
            <Badge className={TONE_BADGE.muted}>Posting linked</Badge>
          ) : (
            <Badge className={TONE_BADGE.warning}>No posting</Badge>
          )}
        </div>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <div className="text-sm">
          <p className="font-medium">{[m.subject, m.company].filter(Boolean).join(" · ")}</p>
          {m.reason && <p className="text-muted-foreground">{m.reason}</p>}
        </div>
        {m.message && (
          <details className="text-sm">
            <summary className="cursor-pointer text-muted-foreground hover:text-foreground">Their message</summary>
            <p className="mt-2 whitespace-pre-line border-l-2 pl-3 text-muted-foreground">{m.message}</p>
          </details>
        )}
        {job ? (
          <div className="flex flex-col gap-2 rounded-lg border p-3">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div>
                <p className="font-medium">{job.title}</p>
                <p className="text-sm text-muted-foreground">{[job.company, job.location, formatSalary(job.salaryMin, job.salaryMax, job.salaryCurrency)].filter(Boolean).join(" · ")}</p>
              </div>
              {job.score != null ? <Badge className="tabular-nums">{job.score}</Badge> : <Badge className={TONE_BADGE.muted}>Not scored yet</Badge>}
            </div>
            {job.application && <MessageApplication app={job.application} job={`${job.title} at ${job.company}`} />}
            {!job.application && m.wanted && <p className="text-sm text-muted-foreground">Its application is prepared on the next run, whatever its score.</p>}
          </div>
        ) : (
          m.posting_url && (
            <p className="text-sm text-muted-foreground">
              <a href={m.posting_url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 hover:underline">
                Open the posting <ExternalLink className="size-3.5" aria-hidden />
              </a>
              {" "}Jobrx follows its board when it can read it, and links the job here once it finds it.
            </p>
          )
        )}
        {m.draft && (
          <div className="rounded-lg bg-muted/50 p-3 text-sm">
            <p className="text-xs text-muted-foreground">Reply drafted by Claude: you send it on LinkedIn</p>
            <p className="mt-1 whitespace-pre-line">{m.draft}</p>
          </div>
        )}
        <MessageActions id={m.id} who={who} draft={m.draft} threadUrl={m.link_url} canWant={!!job && !job.application && !m.wanted} open={open} />
      </CardContent>
    </Card>
  );
}

/**
 * To do's From recruiters: recruiters' LinkedIn messages (with a drafted reply, and the job when Jobrx has it), each recruiter's Paraform list, with the roles they sent (approve one and the runner
 * fills its application on Paraform), and the best-scored roles Paraform suggests alongside, to add.
 */
export function Recruiters({ lists, messages, now }: { lists: Outreach[]; messages: RecruiterMessage[]; now: Date }) {
  if (lists.length === 0 && messages.length === 0) {
    return (
      <Card>
        <CardContent className="pt-6 text-sm text-muted-foreground">
          No recruiters have reached out yet. When one messages you on LinkedIn, or emails you a Paraform list, it shows here.
        </CardContent>
      </Card>
    );
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4 md:overflow-auto">
      {messages.map((m) => <MessageCard key={m.id} message={m} now={now} />)}
      {lists.map((list) => (
        <Card key={list.listId} className="shrink-0">
          <CardHeader>
            <CardTitle className="text-base">{list.recruiter ?? "A recruiter"} on Paraform</CardTitle>
            <CardDescription className="flex flex-wrap items-center gap-x-2">
              {list.subject && <span>&ldquo;{list.subject}&rdquo;</span>}
              <span>Sent {ago(list.foundAt, now)}</span>
              <a href={paraformListUrl(list.listId)} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 hover:underline">
                Open the list <ExternalLink className="size-3.5" aria-hidden />
              </a>
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            {list.roles.length === 0 ? (
              <p className="text-sm text-muted-foreground">Every role on this list is done or set aside.</p>
            ) : (
              <ul className="flex flex-col gap-3">{list.roles.map((r) => <RoleCard key={r.roleId} role={r} />)}</ul>
            )}
            {list.more.length > 0 && (
              <section aria-label={`Also on ${list.recruiter ?? "the recruiter"}'s list`} className="flex flex-col gap-2 rounded-lg bg-muted/50 p-3">
                <h3 className="text-sm font-medium">Also on {list.recruiter ?? "the recruiter"}&apos;s list</h3>
                <ul className="flex flex-col gap-2">
                  {list.more.map((r) => (
                    <li key={r.roleId} className="flex flex-wrap items-center justify-between gap-2 text-sm">
                      <span>
                        <span className="font-medium">{r.title}</span>
                        <span className="text-muted-foreground"> · {[r.company, r.location, formatSalary(r.salaryMin, r.salaryMax, r.salaryCurrency)].filter(Boolean).join(" · ")}</span>
                      </span>
                      <span className="flex items-center gap-2">
                        <Score role={r} />
                        <RoleChoice roleId={r.roleId} role={roleName(r)} add dismiss />
                      </span>
                    </li>
                  ))}
                </ul>
              </section>
            )}
          </CardContent>
        </Card>
      ))}
    </div>
  );
}
