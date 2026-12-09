import Link from "next/link";
import { ExternalLink } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { paraformListUrl } from "@/server/integrations/ats/paraform";
import type { Outreach, OutreachRole } from "@/server/modules/discovery/paraform-lists";
import { ago, formatSalary } from "@/shared/format";
import { statusInfo, TONE_BADGE } from "../../_components/status";
import { QuickDecide } from "./quick-decide";
import { RoleChoice } from "./role-choice";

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

/**
 * To do's From recruiters: each recruiter's Paraform list, with the roles they sent (approve one and the runner
 * fills its application on Paraform), and the best-scored roles Paraform suggests alongside, to add.
 */
export function Recruiters({ lists, now }: { lists: Outreach[]; now: Date }) {
  if (lists.length === 0) {
    return (
      <Card>
        <CardContent className="pt-6 text-sm text-muted-foreground">
          No recruiters have sent you a list yet. When a recruiter emails you a Paraform list, its roles show here.
        </CardContent>
      </Card>
    );
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4 md:overflow-auto">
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
