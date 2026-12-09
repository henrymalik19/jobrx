import Link from "next/link";
import { Suspense, type ReactNode } from "react";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ownerContext } from "@/server/auth/require-owner";
import { filtersToParams, parseJobFilters, type JobFilters } from "@/server/modules/jobs/jobs.service";
import { browseJobs, type BrowsedJob } from "@/server/modules/matching/matching.service";
import { listCompanyLimits } from "@/server/modules/companies/apply-limits";
import { limitDate } from "../../_components/company-limit";
import { SiteBadge } from "../../_components/site-badge";
import { ago, formatSalary } from "@/shared/format";
import { parsePage } from "@/shared/paginate";
import { cardsOnPhone, Pager, scrollingTable } from "../../_components/data-table";
import { AutoSubmitForm } from "./auto-submit-form";
import { MoreFilters } from "./more-filters";
import { TableSkeleton } from "../../_components/skeletons";
import { cn } from "@/shared/cn";

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

function Filters({ filters }: { filters: JobFilters }) {
  return (
    // A GET form: filters live in the URL, so they survive reloads and links.
    // Dropdowns apply on change; the search box applies on Enter or Apply.
    <AutoSubmitForm className="flex flex-wrap items-end gap-3">
      {filters.sort !== "found" && <input type="hidden" name="sort" value={filters.sort} />}
      <Input name="q" defaultValue={filters.q} placeholder="Title or company" className="w-64 max-md:w-auto max-md:min-w-0 max-md:flex-1" aria-label="Search title or company" />
      {/* On a phone the rest is behind a button, with how many are set (not counting the search). */}
      <MoreFilters count={Object.keys(filtersToParams(filters)).filter((k) => k !== "q" && k !== "sort").length}>
      <NativeSelect name="match" defaultValue={filters.match} aria-label="Match">
        <NativeSelectOption value="relevant">Relevant (not ruled out)</NativeSelectOption>
        <NativeSelectOption value="matched">Matched (at or above threshold)</NativeSelectOption>
        <NativeSelectOption value="ruled_out">Ruled out by your criteria</NativeSelectOption>
        <NativeSelectOption value="all">All jobs</NativeSelectOption>
      </NativeSelect>
      <NativeSelect name="remote" defaultValue={filters.remote} aria-label="Remote">
        <NativeSelectOption value="any">Any location type</NativeSelectOption>
        <NativeSelectOption value="remote">Remote</NativeSelectOption>
        <NativeSelectOption value="hybrid">Hybrid</NativeSelectOption>
        <NativeSelectOption value="onsite">On-site</NativeSelectOption>
        <NativeSelectOption value="unknown">Not stated</NativeSelectOption>
      </NativeSelect>
      <NativeSelect name="site" defaultValue={filters.site} aria-label="Site">
        <NativeSelectOption value="any">Any site</NativeSelectOption>
        <NativeSelectOption value="greenhouse">Greenhouse</NativeSelectOption>
        <NativeSelectOption value="ashby">Ashby</NativeSelectOption>
        <NativeSelectOption value="lever">Lever</NativeSelectOption>
        <NativeSelectOption value="linkedin">LinkedIn</NativeSelectOption>
        <NativeSelectOption value="paraform">Paraform</NativeSelectOption>
      </NativeSelect>
      <NativeSelect name="posted" defaultValue={filters.posted} aria-label="Posted within">
        <NativeSelectOption value="7">Posted in last 7 days</NativeSelectOption>
        <NativeSelectOption value="30">Posted in last 30 days</NativeSelectOption>
        <NativeSelectOption value="90">Posted in last 90 days</NativeSelectOption>
        <NativeSelectOption value="any">Posted any time</NativeSelectOption>
      </NativeSelect>
      <NativeSelect name="found" defaultValue={filters.found} aria-label="Found">
        <NativeSelectOption value="any">Found any time</NativeSelectOption>
        <NativeSelectOption value="1">Found in last 24h</NativeSelectOption>
        <NativeSelectOption value="7">Found in last 7 days</NativeSelectOption>
        <NativeSelectOption value="30">Found in last 30 days</NativeSelectOption>
      </NativeSelect>
      <NativeSelect name="state" defaultValue={filters.state} aria-label="Open or closed">
        <NativeSelectOption value="open">Open</NativeSelectOption>
        <NativeSelectOption value="closed">Closed</NativeSelectOption>
        <NativeSelectOption value="all">Open and closed</NativeSelectOption>
      </NativeSelect>
      <div className="flex items-center gap-2">
        <Button type="submit">Apply</Button>
        <Link href="/app/jobs" className={buttonVariants({ variant: "ghost" })}>Reset</Link>
      </div>
      </MoreFilters>
    </AutoSubmitForm>
  );
}

const REMOTE_LABEL: Record<string, string> = { remote: "Remote", hybrid: "Hybrid", onsite: "On-site" };

/** Turns a hard-filter reason ("salary: 139000 below 150000") into a short label. */
function reasonLabel(reason: string | null): string {
  if (!reason) return "ruled out";
  const salary = /^salary: \d+ below (\d+)$/.exec(reason);
  if (salary) return `salary under $${Math.round(Number(salary[1]) / 1000)}k`;
  return reason;
}

function ScoreBadge({ job, threshold }: { job: BrowsedJob; threshold: number }) {
  const { score, matchStatus: status } = job;
  if (status === "filtered") return <span className="text-xs text-muted-foreground">{reasonLabel(job.filterReason)}</span>;
  if (status === "failed") return <span className="text-xs text-destructive">failed</span>;
  if (score == null) return <span className="text-muted-foreground">—</span>;
  return <Badge variant={score >= threshold ? "default" : "secondary"} className="tabular-nums">{score}</Badge>;
}

/** A column header that sorts the list by its column (newest or best first), keeping the other filters. */
function SortHead({ sort, current, params, className, children }: {
  sort: JobFilters["sort"]; current: JobFilters["sort"]; params: Record<string, string>; className?: string; children: ReactNode;
}) {
  const href = `/app/jobs?${new URLSearchParams({ ...params, sort })}`;
  const active = sort === current;
  return (
    <TableHead className={className} aria-sort={active ? "descending" : "none"}>
      <Link href={href} className={active ? "font-semibold text-foreground underline underline-offset-4" : "hover:text-foreground hover:underline"}>
        {children}{active ? " ↓" : ""}
      </Link>
    </TableHead>
  );
}

async function Jobs({ searchParams }: { searchParams: SearchParams }) {
  const { db, owner } = await ownerContext();
  const params = await searchParams;
  const filters = parseJobFilters(params);
  const now = new Date();
  const [{ page, threshold }, limits] = await Promise.all([
    browseJobs(db, owner.id, filters, parsePage(params.page), now),
    listCompanyLimits(db, owner.id, now),
  ]);
  const keep = filtersToParams(filters);
  const detailQuery = new URLSearchParams({ ...keep, ...(page.page > 1 ? { page: String(page.page) } : {}) }).toString();

  return (
    <Card className={scrollingTable.card}>
      <CardHeader>
        <CardTitle>{page.total.toLocaleString()} jobs</CardTitle>
        <CardDescription>Jobs discovered from your companies&apos; boards and the runner&apos;s LinkedIn searches that passed the title filter.</CardDescription>
      </CardHeader>
      <CardContent className={scrollingTable.content}>
        <div className="pb-4">
          <Filters filters={filters} />
        </div>
        {page.total === 0 ? (
          Object.keys(keep).length > 0 ? (
            <p className="text-sm text-muted-foreground">No jobs match these filters.</p>
          ) : (
            <p className="text-sm text-muted-foreground">
              No jobs yet. They show up here after the next discovery run that finds postings for your{" "}
              <Link href="/app/search" className="font-medium text-foreground underline underline-offset-2">target roles on Search</Link>.
            </p>
          )
        ) : (
          <>
            <Table className={cardsOnPhone.table} containerClassName={scrollingTable.container}>
              <TableHeader className={scrollingTable.header}>
                <TableRow>
                  <SortHead sort="score" current={filters.sort} params={keep} className="text-right">Score</SortHead>
                  <TableHead>Title</TableHead>
                  <TableHead>Company</TableHead>
                  <TableHead>Location</TableHead>
                  <TableHead>Salary</TableHead>
                  <TableHead>Site</TableHead>
                  <SortHead sort="posted" current={filters.sort} params={keep}>Posted</SortHead>
                  <SortHead sort="found" current={filters.sort} params={keep}>Found</SortHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {page.items.map((j) => (
                  <TableRow key={j.id} className={j.closed_at ? "text-muted-foreground" : ""}>
                    <TableCell className="text-right max-md:order-1" data-label="Match">
                      <ScoreBadge job={j} threshold={threshold} />
                    </TableCell>
                    <TableCell className={cn("max-w-md whitespace-normal", cardsOnPhone.first)}>
                      <Link href={`/app/jobs/${j.id}${detailQuery ? `?${detailQuery}` : ""}`} className="font-medium hover:underline">
                        {j.title}
                      </Link>
                      {j.closed_at && <Badge variant="outline" className="ml-2">Closed</Badge>}
                    </TableCell>
                    <TableCell>
                      {j.company_name}
                      {/* At its limit on applications: nothing new is prepared there until then. */}
                      {(() => {
                        const until = j.company_id ? limits.get(j.company_id)?.pausedUntil : null;
                        return until ? (
                          <Badge variant="outline" className="ml-2 border-warning/40 text-warning" title={limits.get(j.company_id!)?.reason ?? undefined}>
                            paused until {limitDate(until)}
                          </Badge>
                        ) : null;
                      })()}
                    </TableCell>
                    <TableCell className="max-w-xs whitespace-normal">
                      <span className="text-muted-foreground">{j.location ?? "—"}</span>
                      {j.remote_type && REMOTE_LABEL[j.remote_type] && (
                        <Badge variant="secondary" className="ml-2">{REMOTE_LABEL[j.remote_type]}</Badge>
                      )}
                    </TableCell>
                    {/* No salary: a dash in the table, nothing on a phone's card. */}
                    <TableCell className={cn("tabular-nums", !formatSalary(j.salary_min, j.salary_max, j.salary_currency) && "max-md:hidden")} data-label="Salary">{formatSalary(j.salary_min, j.salary_max, j.salary_currency) || "—"}</TableCell>
                    <TableCell data-label="Site"><SiteBadge source={j.source} /></TableCell>
                    <TableCell className="text-muted-foreground" data-label="Posted">{j.posted_at ? ago(j.posted_at, now) : "—"}</TableCell>
                    <TableCell className="text-muted-foreground" data-label="Found">{ago(j.first_seen_at, now)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
            <Pager page={page} basePath="/app/jobs" params={keep} />
          </>
        )}
      </CardContent>
    </Card>
  );
}

/** Jobs: every discovered job with its match score, filterable and sortable (including by score), 50 per page. */
export default function JobsPage({ searchParams }: { searchParams: SearchParams }) {
  return (
    <main className="flex flex-col gap-6 md:h-full">
      <h1 className="text-2xl font-semibold tracking-tight">Jobs</h1>
      <Suspense fallback={<TableSkeleton rows={10} />}>
        <Jobs searchParams={searchParams} />
      </Suspense>
    </main>
  );
}
