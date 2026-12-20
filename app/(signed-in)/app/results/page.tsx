import Link from "next/link";
import { Suspense } from "react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { ownerContext } from "@/server/auth/require-owner";
import { listSent, REPLIES_TO_COMPARE, summarize, type ResultRow } from "@/server/modules/applications/results";
import { cn } from "@/shared/cn";
import { ago } from "@/shared/format";
import { OverviewSkeleton } from "../../_components/skeletons";
import { statusInfo } from "../../_components/status";

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

/** The date ranges Results offers, by days (0: everything). */
const RANGES = [
  { days: 30, label: "Last 30 days" },
  { days: 90, label: "Last 90 days" },
  { days: 0, label: "All time" },
] as const;

const pct = (n: number, of: number) => (of ? Math.round((n / of) * 100) : 0);

function Stat({ label, value, hint }: { label: string; value: number; hint: string }) {
  return (
    <Card className="gap-1 py-4">
      <CardContent className="px-4">
        <p className="text-xs text-muted-foreground">{label}</p>
        <p className="text-2xl font-semibold tabular-nums">{value}</p>
        <p className="text-xs text-muted-foreground">{hint}</p>
      </CardContent>
    </Card>
  );
}

/** A row's bar: heard back, rejected, no answer, as shares of what it sent. */
function Bar({ row }: { row: ResultRow }) {
  const waiting = row.sent - row.heard - row.rejected;
  return (
    <div className="flex h-3 overflow-hidden rounded bg-muted" aria-hidden>
      <span className="bg-success" style={{ width: `${pct(row.heard, row.sent)}%` }} />
      <span className="bg-destructive/80" style={{ width: `${pct(row.rejected, row.sent)}%` }} />
      <span className="bg-muted-foreground/25" style={{ width: `${pct(waiting, row.sent)}%` }} />
    </div>
  );
}

const GRID = "grid grid-cols-[minmax(7rem,10rem)_minmax(0,1fr)_3rem_4.5rem_4.5rem] items-center gap-3";

/** One breakdown: a row per group, each opening to its applications. */
function Breakdown({ title, hint, rows, now }: { title: string; hint?: string; rows: ResultRow[]; now: Date }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{title}</CardTitle>
        {hint && <CardDescription>{hint}</CardDescription>}
      </CardHeader>
      <CardContent className="overflow-x-auto">
        <div className="min-w-[30rem]">
          <div className={cn(GRID, "pb-1 text-xs text-muted-foreground")}>
            <span />
            <span />
            <span className="text-right">Sent</span>
            <span className="text-right">Heard back</span>
            <span className="text-right">Rejected</span>
          </div>
          {rows.map((row) => (
            <details key={row.label} className="group border-t">
              <summary
                className={cn(GRID, "cursor-pointer list-none py-2 text-sm hover:bg-muted/40 [&::-webkit-details-marker]:hidden")}
                aria-label={`${row.label}: ${row.sent} sent, ${row.heard} heard back, ${row.rejected} rejected`}
              >
                <span className="flex items-center gap-1.5">
                  <span className="text-muted-foreground transition-transform group-open:rotate-90" aria-hidden>›</span>
                  {row.label}
                </span>
                <Bar row={row} />
                <span className="text-right tabular-nums">{row.sent}</span>
                <span className="text-right tabular-nums">{row.heard}</span>
                <span className="text-right tabular-nums">{row.rejected}</span>
              </summary>
              <ul className="mb-2 ml-5 flex flex-col gap-1 text-sm">
                {row.apps.map((a) => (
                  <li key={a.id} className="flex flex-wrap items-baseline gap-x-2">
                    <Link href={`/app/applications/${a.id}`} className="font-medium hover:underline">{a.title}</Link>
                    <span className="text-muted-foreground">{a.company}</span>
                    <span className="text-xs text-muted-foreground">· {statusInfo(a.status).label} · sent {ago(a.sentAt, now)}</span>
                  </li>
                ))}
              </ul>
            </details>
          ))}
        </div>
      </CardContent>
    </Card>
  );
}

async function Results({ searchParams }: { searchParams: SearchParams }) {
  const { db, owner } = await ownerContext();
  const params = await searchParams;
  const asked = Number(Array.isArray(params.days) ? params.days[0] : params.days);
  const range = RANGES.find((r) => r.days === asked) ?? RANGES[1];
  const now = new Date();
  const r = summarize(await listSent(db, owner.id, range.days ? new Date(now.getTime() - range.days * 86_400_000) : null));

  return (
    <>
      <nav className="flex w-fit gap-1 rounded-lg bg-muted p-1" aria-label="Date range">
        {RANGES.map((x) => (
          <Link
            key={x.days}
            href={`/app/results?days=${x.days}`}
            aria-current={x.days === range.days ? "page" : undefined}
            className={cn("rounded-md px-3 py-1.5 text-sm font-medium text-muted-foreground hover:text-foreground", x.days === range.days && "bg-background text-foreground shadow-sm")}
          >
            {x.label}
          </Link>
        ))}
      </nav>
      {r.sent === 0 ? (
        <p className="text-sm text-muted-foreground">Nothing sent in this time. Results fill in as applications go out.</p>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
            <Stat label="Sent" value={r.sent} hint={`${r.byRunner} by the runner, ${r.sent - r.byRunner} by you`} />
            <Stat label="Heard back" value={r.heard} hint={`${pct(r.heard, r.sent)}% · a reply or interview`} />
            <Stat label="Rejected" value={r.rejected} hint={`${pct(r.rejected, r.sent)}%`} />
            <Stat label="No answer yet" value={r.waiting} hint={r.noReply ? `${r.noReply} past 30 days` : "None past 30 days"} />
          </div>
          {(r.heard < REPLIES_TO_COMPARE || pct(r.old, r.sent) >= 25) && (
            <p className="rounded-lg border border-warning/40 bg-warning/10 px-4 py-3 text-sm">
              {r.heard < REPLIES_TO_COMPARE && (
                <>
                  <b>Too few replies to compare yet.</b> With {r.heard} {r.heard === 1 ? "reply" : "replies"}, differences below are luck. They start to
                  mean something at about {REPLIES_TO_COMPARE} replies per row.{" "}
                </>
              )}
              {pct(r.old, r.sent) >= 25 && (
                <>
                  {r.heard < REPLIES_TO_COMPARE ? "What is clear: " : ""}
                  <b>{r.old} of {r.sent} ({pct(r.old, r.sent)}%) went to postings over 2 weeks old.</b>
                </>
              )}
            </p>
          )}
          <div className="flex flex-wrap gap-4 text-xs text-muted-foreground" aria-hidden>
            <span className="flex items-center gap-1.5"><i className="size-2.5 rounded-sm bg-success" />Heard back</span>
            <span className="flex items-center gap-1.5"><i className="size-2.5 rounded-sm bg-destructive/80" />Rejected</span>
            <span className="flex items-center gap-1.5"><i className="size-2.5 rounded-sm bg-muted-foreground/25" />No answer</span>
          </div>
          <Breakdown title="By how old the posting was when you applied" hint="Replies usually come from the first few days." rows={r.byAge} now={now} />
          <Breakdown title="By where it was posted" rows={r.bySource} now={now} />
          <Breakdown title="By match score" rows={r.byScore} now={now} />
          <Breakdown title="By resume" rows={r.byResume} now={now} />
          <p className="text-xs text-muted-foreground">Open a row to see its applications.</p>
        </>
      )}
    </>
  );
}

/** Results: what happened to the applications you sent, and what the replies have in common. */
export default function ResultsPage({ searchParams }: { searchParams: SearchParams }) {
  return (
    <main className="flex flex-col gap-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Results</h1>
        <p className="text-sm text-muted-foreground">What happened to the applications you sent, and what the replies have in common.</p>
      </div>
      <Suspense fallback={<OverviewSkeleton />}>
        <Results searchParams={searchParams} />
      </Suspense>
    </main>
  );
}
