import Link from "next/link";
import { Suspense } from "react";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ownerContext } from "@/server/auth/require-owner";
import { catalogClient } from "@/server/db/catalog-client";
import { blockingQuestions, listApplications, settleAnswered, yourSteps, type ApplicationListItem } from "@/server/modules/applications/applications.service";
import { classifyByRules, matchEmail } from "@/server/modules/tracking/classify";
import { listUnmatchedEmails, listUnsortedEmails, type UnmatchedEmail } from "@/server/modules/tracking/tracking.service";
import { cn } from "@/shared/cn";
import { ago, formatSalary } from "@/shared/format";
import { cardsOnPhone, scrollingTable } from "../../_components/data-table";
import { LiveRefresh } from "../../_components/live-refresh";
import { SiteBadge } from "../../_components/site-badge";
import { TONE_BADGE } from "../../_components/status";
import { LinkEmail, type LinkTarget } from "./link-email";
import { Recruiters } from "./recruiters";
import { listOutreach } from "@/server/modules/discovery/paraform-lists";
import { listRecruiterMessages, messageWaiting } from "@/server/modules/outreach/outreach.service";
import { listContactsToSend, notesThisMonth } from "@/server/modules/outreach/linkedin-outreach";
import { TodoOutreach } from "../../_components/linkedin-contacts";
import { QuickDecide } from "./quick-decide";
import { BulkReady, PickBox } from "./bulk-ready";
import { AnswerOnce } from "./answer-once";
import { FollowUps } from "./follow-ups";
import { MeetRecruiters } from "./meet-recruiters";
import { listRecruiters, meetCount } from "@/server/modules/outreach/recruiters";
import { listFollowUps } from "@/server/modules/outreach/follow-ups";
import { canApprove, listRepeatQuestions, OLD_POSTING_DAYS, postedAt } from "@/server/modules/applications/todo-bulk";
import { laneHref, splitLanes, TABS, type TabId } from "./lanes";
import { TableSkeleton } from "../../_components/skeletons";
import { SectionPicker } from "../../_components/section-picker";
import { InfoTip } from "../../_components/info-tip";

type SearchParams = Promise<Record<string, string | string[] | undefined>>;


/** Short label per flag kind (see the application page for the full text). */
const FLAG_LABEL: Record<string, string> = { ai_restriction: "Restricts AI", ai_directed_text: "Text aimed at AI" };
const FLAG_HINT: Record<string, string> = {
  ai_restriction: "The employer limits AI use in applications, so free-text answers were left for you.",
  ai_directed_text: "The page has instructions written for AI tools (often hidden); they were ignored.",
};

const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";

/** One line on what an application needs from you, per lane. */
function Needs({ tab, app }: { tab: TabId; app: ApplicationListItem }) {
  if (tab === "answers") {
    const qs = blockingQuestions(app);
    // The count only: the questions are on the application, and a cut-off line of them said little.
    return <span className="font-medium text-warning">{qs.length} required question{qs.length === 1 ? "" : "s"} to answer</span>;
  }
  const steps = yourSteps(app);
  if (app.status === "manual" && steps.length === 0) {
    const reason = app.prepare_error;
    return (
      <span>
        <Badge className={TONE_BADGE.warning}>Can&apos;t fill automatically</Badge>
        {reason && <span className="mt-1 block truncate text-muted-foreground" title={reason}>{reason}</span>}
      </span>
    );
  }
  const toCheck = app.questions.filter((q) => q.bucket === "drafted" || q.needs_check).length;
  const kinds = [...new Set(((app.flags as { kind: string }[] | null) ?? []).map((f) => f.kind))];
  if (!toCheck && !kinds.length && !steps.length) return <span className="text-muted-foreground">All answers filled</span>;
  return (
    <span className="flex flex-wrap items-center gap-1">
      {steps.length > 0 && (
        <Badge className={TONE_BADGE.warning} title={`The runner fills the rest and leaves this to you in Chrome:\n${steps.map((q) => q.question).join("\n")}`}>
          {steps.length === 1 ? "1 step" : `${steps.length} steps`} for you in Chrome
        </Badge>
      )}
      {toCheck > 0 && <Badge className={TONE_BADGE.info}>{toCheck} to double-check</Badge>}
      {kinds.map((k) => <Badge key={k} className={TONE_BADGE.warning} title={FLAG_HINT[k]}>{FLAG_LABEL[k] ?? k}</Badge>)}
    </span>
  );
}

/** What an unmatched email says: read again with today's rules (which may know better), else as it was sorted. */
function readAgain(e: UnmatchedEmail): string {
  const now = classifyByRules({ fromAddress: e.from, fromName: e.from, subject: e.subject, text: e.snippet });
  return now === "confirmation" || now === "rejection" || now === "interview" || now === "recruiter" ? now : e.kind;
}

/** Emails tracking couldn't tie to one application, or couldn't sort: pick it, and it moves as if matched. */
function UnmatchedEmails({ emails, unsorted, apps, now }: { emails: UnmatchedEmail[]; unsorted: UnmatchedEmail[]; apps: ApplicationListItem[]; now: Date }) {
  // Alphabetical by company, then title, so the one to pick is easy to find.
  const targets: LinkTarget[] = apps
    .map((a) => ({ id: a.id, label: `${a.job.company_name}: ${a.job.title}` }))
    .sort((x, y) => x.label.localeCompare(y.label, undefined, { sensitivity: "base", numeric: true }));
  const tracked = apps.map((a) => ({ id: a.id, status: a.status, company: a.job.company_name, title: a.job.title, submittedAt: a.submitted_at }));
  return (
    <Card className={scrollingTable.card}>
      <CardHeader>
        <CardDescription className="flex items-center gap-1.5">
          Emails tracking couldn&apos;t place. Link each one to its application, or dismiss it.
          <InfoTip label="About unmatched emails">
            Emails in the job inbox that email tracking couldn&apos;t place on its own: ones it couldn&apos;t tell the application
            for, and ones it couldn&apos;t tell what they say. Link one and the application moves as if tracking had caught it (a
            rejection to Closed, an interview to Interviewing); dismiss one that isn&apos;t about an application.
          </InfoTip>
        </CardDescription>
      </CardHeader>
      <CardContent className={scrollingTable.content}>
        {/* One scroller for both lists: the first one isn't squeezed, so it would leave the second none of the card. */}
        <div className="min-h-0 flex-1 md:overflow-auto">
        {unsorted.length > 0 && (
          <div className="mb-6 flex flex-col gap-2">
            <h2 className="text-sm font-medium">Couldn&apos;t tell what it says</h2>
            <p className="flex items-center gap-1.5 text-sm text-muted-foreground">
              Pick what it says and which application.
              <InfoTip label="About emails it couldn't read">
                From an applicant system or a company you applied to, but no rule recognized the wording. Pick what it says
                and the application; it moves as if tracking had caught it.
              </InfoTip>
            </p>
            <Table className={cardsOnPhone.table}>
              <TableBody>
                {unsorted.map((e) => {
                  const guess = matchEmail({ fromAddress: e.from, fromName: e.from, subject: e.subject, text: e.snippet, receivedAt: new Date(e.receivedAt) }, tracked);
                  return (
                    <TableRow key={e.id}>
                      <TableCell className={cn("max-w-md whitespace-normal align-top", cardsOnPhone.first)}>
                        <span className="font-medium">{e.subject || "(no subject)"}</span>
                        <span className="block text-sm text-muted-foreground">{e.from}</span>
                        <span className="mt-1 line-clamp-2 text-xs text-muted-foreground" title={e.snippet}>{e.snippet}</span>
                      </TableCell>
                      <TableCell className={cn("align-top", cardsOnPhone.full)}><LinkEmail emailId={e.id} targets={targets} suggested={guess.app?.id ?? null} /></TableCell>
                      <TableCell className={cn("align-top text-muted-foreground", cardsOnPhone.meta)} data-label="Received">{ago(e.receivedAt, now)}</TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        )}
        {emails.length === 0 ? (
          unsorted.length === 0 && <p className="text-sm text-muted-foreground">No emails waiting to be linked.</p>
        ) : (
          <Table containerClassName="overflow-visible rounded-md border" className={cardsOnPhone.table}>
            <TableHeader className={scrollingTable.header}>
              <TableRow>
                <TableHead>Email</TableHead>
                <TableHead>Application</TableHead>
                <TableHead>Received</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {emails.map((e) => {
                const guess = matchEmail({ fromAddress: e.from, fromName: e.from, subject: e.subject, text: e.snippet, receivedAt: new Date(e.receivedAt) }, tracked);
                return (
                  <TableRow key={e.id}>
                    <TableCell className={cn("max-w-md whitespace-normal align-top", cardsOnPhone.first)}>
                      <span className="font-medium">{e.subject || "(no subject)"}</span>
                      <span className="block text-sm text-muted-foreground">{e.from}</span>
                      <span className="mt-1 line-clamp-2 text-xs text-muted-foreground" title={e.snippet}>{e.snippet}</span>
                    </TableCell>
                    <TableCell className={cn("align-top", cardsOnPhone.full)}>
                      {/* What it says, as tracking read it (read again with today's rules, which may know better): correct it before linking. */}
                      <LinkEmail emailId={e.id} targets={targets} suggested={guess.app?.id ?? null} guess={readAgain(e)} />
                    </TableCell>
                    <TableCell className={cn("align-top text-muted-foreground", cardsOnPhone.meta)} data-label="Received">{ago(e.receivedAt, now)}</TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        )}
        </div>
      </CardContent>
    </Card>
  );
}

async function Todo({ searchParams }: { searchParams: SearchParams }) {
  const { db, owner } = await ownerContext();
  const [found, params, emails, applied, recruiterLists, messages, contacts, notes, followUps, recruiters] = await Promise.all([
    listApplications(db, owner.id, TABS.flatMap((t) => t.statuses)),
    searchParams,
    listUnmatchedEmails(db, owner.id),
    listApplications(db, owner.id, ["approved", "manual", "submitted", "confirmed", "responded", "interviewing", "offer"]),
    listOutreach(db, owner.id),
    listRecruiterMessages(db, owner.id),
    listContactsToSend(db, owner.id),
    notesThisMonth(db, owner.id, new Date()),
    listFollowUps(db, owner.id, new Date()),
    listRecruiters(db, owner.id, new Date()),
  ]);
  const hasMeet = recruiters.on || recruiters.picks.length > 0 || recruiters.accepted.length > 0;
  const hasFollowUps = followUps.outreachOn || followUps.items.length > 0;
  // Roles recruiters sent that wait on you: not prepared yet, to approve, or with questions for you.
  const recruiterWaiting = recruiterLists
    .flatMap((l) => l.roles)
    .filter((r) => !r.application || ["queued", "needs_input"].includes(r.application.status) || (r.application.status === "manual" && r.application.applyNote == null)).length
    + messages.filter(messageWaiting).length
    + contacts.length;
  const hasRecruiters = recruiterLists.length > 0 || messages.length > 0 || contacts.length > 0;
  // One in Missing answers with nothing left to answer moves on now, so it isn't listed as waiting on you.
  const moved = await settleAnswered(db, catalogClient(), owner.id, found).catch(() => [] as string[]);
  const listed = moved.length ? await listApplications(db, owner.id, TABS.flatMap((t) => t.statuses)) : found;
  const unsorted = await listUnsortedEmails(
    db,
    owner.id,
    applied.map((a) => ({ id: a.id, status: a.status, company: a.job.company_name, title: a.job.title, submittedAt: a.submitted_at })),
  );
  const waiting = emails.length + unsorted.length;
  // Ones the apply runner handed back are on the board (Runner stuck).
  const byTab = splitLanes(listed);
  // Without a tab in the URL, open the first lane that has something in it.
  const asked = TABS.find((t) => t.id === one(params.tab));
  const showRecruiters = one(params.tab) === "recruiters";
  const showFollowUps = one(params.tab) === "followup";
  const showMeet = one(params.tab) === "meet";
  const showEmails = !showRecruiters && !showFollowUps && !showMeet && (one(params.tab) === "emails" || (!asked && TABS.every((t) => byTab[t.id].length === 0) && waiting > 0));
  const special = showRecruiters ? "recruiters" : showFollowUps ? "followup" : showMeet ? "meet" : showEmails ? "emails" : null;
  const current = asked ?? TABS.find((t) => byTab[t.id].length > 0) ?? TABS[0];
  const rows = byTab[current.id];
  const now = new Date();
  const ready = current.id === "ready" && !special;
  const oldCount = ready ? rows.filter((a) => Date.parse(postedAt(a)) < now.getTime() - OLD_POSTING_DAYS * 86_400_000).length : 0;
  const repeats = current.id === "answers" && !special && rows.length > 1 ? await listRepeatQuestions(db, owner.id) : null;

  const sections = [
    ...TABS.map((t) => ({ href: `/app/todo?tab=${t.id}`, label: t.label, count: byTab[t.id].length })),
    ...(hasFollowUps ? [{ href: "/app/todo?tab=followup", label: "Follow up", count: followUps.items.length }] : []),
    ...(hasMeet ? [{ href: "/app/todo?tab=meet", label: "Recruiters to meet", count: meetCount(recruiters) }] : []),
    { href: "/app/todo?tab=emails", label: "Unmatched emails", count: waiting },
    // Only once a recruiter has reached out.
    ...(hasRecruiters ? [{ href: "/app/todo?tab=recruiters", label: "From recruiters", count: recruiterWaiting }] : []),
  ];
  const tabClass = (on: boolean) =>
    cn(
      "shrink-0 whitespace-nowrap rounded-md px-3 py-1.5 text-sm font-medium text-muted-foreground transition-colors hover:text-foreground",
      on && "bg-background text-foreground shadow-sm",
    );
  return (
    <>
      {/* A phone has a list to pick from; the tabs would run off its screen. */}
      <SectionPicker
        sections={sections}
        current={special ? `/app/todo?tab=${special}` : `/app/todo?tab=${current.id}`}
        label="To do lanes"
        className="md:hidden"
      />
      <nav className="flex w-fit max-w-full shrink-0 gap-1 overflow-x-auto rounded-lg bg-muted p-1 max-md:hidden" aria-label="To do lanes">
        {TABS.map((t) => (
          <Link
            key={t.id}
            href={`/app/todo?tab=${t.id}`}
            aria-current={!special && current.id === t.id ? "page" : undefined}
            className={tabClass(!special && current.id === t.id)}
          >
            {t.label}
            <span className="ml-1.5 text-xs tabular-nums text-muted-foreground">{byTab[t.id].length}</span>
          </Link>
        ))}
        {hasFollowUps && (
          <Link href="/app/todo?tab=followup" aria-current={showFollowUps ? "page" : undefined} className={tabClass(showFollowUps)}>
            Follow up
            <span className="ml-1.5 text-xs tabular-nums text-muted-foreground">{followUps.items.length}</span>
          </Link>
        )}
        {hasMeet && (
          <Link href="/app/todo?tab=meet" aria-current={showMeet ? "page" : undefined} className={tabClass(showMeet)}>
            Recruiters to meet
            <span className="ml-1.5 text-xs tabular-nums text-muted-foreground">{meetCount(recruiters)}</span>
          </Link>
        )}
        <Link
          href="/app/todo?tab=emails"
          aria-current={showEmails ? "page" : undefined}
          className={tabClass(showEmails)}
        >
          Unmatched emails
          <span className="ml-1.5 text-xs tabular-nums text-muted-foreground">{waiting}</span>
        </Link>
        {hasRecruiters && (
          <Link href="/app/todo?tab=recruiters" aria-current={showRecruiters ? "page" : undefined} className={tabClass(showRecruiters)}>
            From recruiters
            <span className="ml-1.5 text-xs tabular-nums text-muted-foreground">{recruiterWaiting}</span>
          </Link>
        )}
      </nav>

      {showRecruiters ? (
        <div className="flex flex-col gap-6">
          <TodoOutreach contacts={contacts} notesLeft={notes.left} />
          <Recruiters lists={recruiterLists} messages={messages} now={now} />
        </div>
      ) : showFollowUps ? <FollowUps lane={followUps} /> : showMeet ? <MeetRecruiters data={recruiters} /> : showEmails ? <UnmatchedEmails emails={emails} unsorted={unsorted} apps={applied} now={now} /> : (

      <Card className={scrollingTable.card}>
        <CardHeader>
          <CardDescription className="flex items-center gap-1.5">
            {current.hint}
            <InfoTip label={`About ${current.label}`}>{current.about}</InfoTip>
          </CardDescription>
        </CardHeader>
        <CardContent className={scrollingTable.content}>
          {/* Ready to approve keeps its bulk bar when empty: Undo after skipping every old one is on it. */}
          {rows.length === 0 && !ready ? (
            <p className="text-sm text-muted-foreground">{current.empty}</p>
          ) : (
            <>
            {repeats && repeats.questions.length > 0 && (
              <div className="mb-4 shrink-0 border-b pb-4 md:max-h-[50%] md:overflow-auto">
                <AnswerOnce
                  questions={repeats.questions.map((q) => ({ key: q.key, question: q.question, fieldType: q.fieldType, options: q.options, apps: new Set(q.rows.map((r) => r.applicationId)).size }))}
                  needs={repeats.needs}
                />
              </div>
            )}
            {ready ? (
              <BulkReady rows={rows.length} oldCount={oldCount} oldDays={OLD_POSTING_DAYS}>
            {rows.length === 0 ? <p className="text-sm text-muted-foreground">{current.empty}</p> : (
            <Table containerClassName={scrollingTable.container} className={cardsOnPhone.table}>
              <TableHeader className={scrollingTable.header}>
                <TableRow>
                  {ready && <TableHead className="w-8"><span className="sr-only">Select</span></TableHead>}
                  <TableHead className="text-right">Score</TableHead>
                  <TableHead>Job</TableHead>
                  <TableHead>{current.id === "ready" ? "To look at" : "What it needs"}</TableHead>
                  <TableHead>Salary</TableHead>
                  <TableHead>{ready ? "Posted" : "Prepared"}</TableHead>
                  <TableHead><span className="sr-only">Approve or skip</span></TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((a) => (
                  <TableRow key={a.id} className="transition-opacity has-[[data-decided]]:opacity-50">
                    {ready && (
                      <TableCell className="w-8 align-top max-md:order-first">
                        <PickBox id={a.id} job={`${a.job.title} at ${a.job.company_name}`} approvable={canApprove(a)} />
                      </TableCell>
                    )}
                    <TableCell className="text-right align-top max-md:order-2" data-label={a.score != null ? "Match" : undefined}>
                      {a.score != null ? <Badge className="tabular-nums">{a.score}</Badge> : <span className="text-muted-foreground max-md:hidden">—</span>}
                    </TableCell>
                    <TableCell className={cn("max-w-xs whitespace-normal align-top", cardsOnPhone.first)}>
                      <Link href={laneHref(a.id, current.id)} className="font-medium hover:underline">{a.job.title}</Link>
                      <div className="flex flex-wrap items-center gap-x-2 text-sm text-muted-foreground">
                        {a.job.company_name}{a.job.location ? ` · ${a.job.location}` : ""}
                        <SiteBadge source={a.job.source} />
                      </div>
                    </TableCell>
                    <TableCell className={cn("max-w-md whitespace-normal align-top text-sm max-md:order-1", cardsOnPhone.full)}><Needs tab={current.id} app={a} /></TableCell>
                    <TableCell className={cn("align-top tabular-nums max-md:order-3", cardsOnPhone.meta)} data-label="Salary">{formatSalary(a.job.salary_min, a.job.salary_max, a.job.salary_currency) || "—"}</TableCell>
                    <TableCell className={cn("align-top text-muted-foreground max-md:order-4", cardsOnPhone.meta)} data-label={ready ? "Posted" : "Prepared"}>{ready ? ago(postedAt(a), now) : a.prepared_at ? ago(a.prepared_at, now) : "—"}</TableCell>
                    <TableCell className="text-right align-top max-md:order-last max-md:ml-auto">
                      {/* Same rule as Approve on its page: a manual one the runner wrote a note on is yours to apply. */}
                      <QuickDecide applicationId={a.id} job={`${a.job.title} at ${a.job.company_name}`} canApprove={canApprove(a)} />
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
            )}
              </BulkReady>
            ) : (
            <Table containerClassName={scrollingTable.container} className={cardsOnPhone.table}>
              <TableHeader className={scrollingTable.header}>
                <TableRow>
                  {ready && <TableHead className="w-8"><span className="sr-only">Select</span></TableHead>}
                  <TableHead className="text-right">Score</TableHead>
                  <TableHead>Job</TableHead>
                  <TableHead>{current.id === "ready" ? "To look at" : "What it needs"}</TableHead>
                  <TableHead>Salary</TableHead>
                  <TableHead>{ready ? "Posted" : "Prepared"}</TableHead>
                  <TableHead><span className="sr-only">Approve or skip</span></TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((a) => (
                  <TableRow key={a.id} className="transition-opacity has-[[data-decided]]:opacity-50">
                    {ready && (
                      <TableCell className="w-8 align-top max-md:order-first">
                        <PickBox id={a.id} job={`${a.job.title} at ${a.job.company_name}`} approvable={canApprove(a)} />
                      </TableCell>
                    )}
                    <TableCell className="text-right align-top max-md:order-2" data-label={a.score != null ? "Match" : undefined}>
                      {a.score != null ? <Badge className="tabular-nums">{a.score}</Badge> : <span className="text-muted-foreground max-md:hidden">—</span>}
                    </TableCell>
                    <TableCell className={cn("max-w-xs whitespace-normal align-top", cardsOnPhone.first)}>
                      <Link href={laneHref(a.id, current.id)} className="font-medium hover:underline">{a.job.title}</Link>
                      <div className="flex flex-wrap items-center gap-x-2 text-sm text-muted-foreground">
                        {a.job.company_name}{a.job.location ? ` · ${a.job.location}` : ""}
                        <SiteBadge source={a.job.source} />
                      </div>
                    </TableCell>
                    <TableCell className={cn("max-w-md whitespace-normal align-top text-sm max-md:order-1", cardsOnPhone.full)}><Needs tab={current.id} app={a} /></TableCell>
                    <TableCell className={cn("align-top tabular-nums max-md:order-3", cardsOnPhone.meta)} data-label="Salary">{formatSalary(a.job.salary_min, a.job.salary_max, a.job.salary_currency) || "—"}</TableCell>
                    <TableCell className={cn("align-top text-muted-foreground max-md:order-4", cardsOnPhone.meta)} data-label={ready ? "Posted" : "Prepared"}>{ready ? ago(postedAt(a), now) : a.prepared_at ? ago(a.prepared_at, now) : "—"}</TableCell>
                    <TableCell className="text-right align-top max-md:order-last max-md:ml-auto">
                      {/* Same rule as Approve on its page: a manual one the runner wrote a note on is yours to apply. */}
                      <QuickDecide applicationId={a.id} job={`${a.job.title} at ${a.job.company_name}`} canApprove={canApprove(a)} />
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
            )}
            </>
          )}
        </CardContent>
      </Card>
      )}
    </>
  );
}

/** To do: applications waiting on you before approval, one row per application, in two lanes. Stuck ones are on the board. */
export default function TodoPage({ searchParams }: { searchParams: SearchParams }) {
  return (
    <main className="flex flex-col gap-6 md:h-full">
      <LiveRefresh />
      <h1 className="text-2xl font-semibold tracking-tight">To do</h1>
      <Suspense fallback={<TableSkeleton tabs={4} />}>
        <Todo searchParams={searchParams} />
      </Suspense>
    </main>
  );
}
