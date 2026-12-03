import { CircleCheck } from "lucide-react";
import Link from "next/link";
import { Suspense } from "react";
import { Badge } from "@/components/ui/badge";
import { buttonVariants } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ownerContext } from "@/server/auth/require-owner";
import { DESKTOP_DOWNLOAD_URL } from "@/server/modules/apply/runner-status";
import { getOverview, type Setup, type Tile } from "@/server/modules/dashboard/overview.service";
import { cn } from "@/shared/cn";
import { ago, formatSalary } from "@/shared/format";
import { InfoTip } from "../_components/info-tip";
import { LiveRefresh } from "../_components/live-refresh";
import { statusInfo, type Tone } from "../_components/status";
import { OverviewSkeleton } from "../_components/skeletons";
import { cardsOnPhone } from "@/app/(signed-in)/_components/data-table";

/** Left accent per tone, so "waiting on you" numbers stand out from the rest. */
const TONE_ACCENT: Record<Tone, string> = {
  warning: "border-l-4 border-l-warning",
  info: "border-l-4 border-l-info",
  success: "border-l-4 border-l-success",
  muted: "",
  destructive: "border-l-4 border-l-destructive",
};

function TileCard({ t }: { t: Tile }) {
  const tone = t.status ? statusInfo(t.status).tone : "muted";
  const accent = t.value > 0 ? TONE_ACCENT[tone] : "";
  const number = <div className="text-2xl font-semibold tabular-nums">{t.value.toLocaleString()}</div>;
  return (
    <Card size="sm" className={cn(accent, t.href && "transition-colors hover:bg-muted/50")}>
      <CardHeader>
        <CardDescription className="flex items-center gap-1.5">
          {t.label}
          <InfoTip label={`About ${t.label}`}>{t.hint}</InfoTip>
        </CardDescription>
        {t.href ? <Link href={t.href} className="hover:underline">{number}</Link> : number}
      </CardHeader>
    </Card>
  );
}

function Tiles({ tiles, className }: { tiles: Tile[]; className?: string }) {
  return (
    <div className={cn("grid grid-cols-2 gap-3 sm:grid-cols-3", className)}>
      {tiles.map((t) => <TileCard key={t.label} t={t} />)}
    </div>
  );
}

/** First-run steps, in order, each done or not from the user's own data. Hidden once all are done. */
function SetupCard({ setup }: { setup: Setup }) {
  const steps = [
    { done: setup.profile, label: "Fill in your profile", detail: "Your name and application email go on every application.", href: "/app/profile", cta: "Open Profile" },
    { done: setup.roles, label: "Add your target roles", detail: "Jobs are found and scored against them.", href: "/app/search", cta: "Open Search" },
    {
      done: setup.runner,
      label: "Install the Jobrx app and sign in",
      detail: "It fills approved applications in Chrome on your computer.",
      href: DESKTOP_DOWNLOAD_URL,
      cta: "Get the app for Mac or Windows",
      external: true,
    },
  ];
  if (steps.every((s) => s.done)) return null;
  const left = steps.filter((s) => !s.done).length;
  return (
    <Card size="sm" aria-labelledby="setup-title">
      <CardHeader>
        <CardTitle id="setup-title">Get set up</CardTitle>
        <CardDescription>{left} of 3 steps left.</CardDescription>
      </CardHeader>
      <CardContent>
        <ol className="flex flex-col gap-3">
          {steps.map((s, i) => (
            <li key={s.label} className="flex items-start gap-3">
              {s.done ? (
                <CircleCheck className="mt-0.5 size-5 shrink-0 text-success" aria-hidden />
              ) : (
                <span className="mt-0.5 grid size-5 shrink-0 place-items-center rounded-full border text-xs tabular-nums text-muted-foreground" aria-hidden>
                  {i + 1}
                </span>
              )}
              <div className="flex min-w-0 flex-col gap-0.5">
                <span className={cn("text-sm font-medium", s.done && "text-muted-foreground line-through")}>
                  {s.label}
                  <span className="sr-only">{s.done ? " (done)" : " (to do)"}</span>
                </span>
                {!s.done && (
                  <span className="text-sm text-muted-foreground">
                    {s.detail}{" "}
                    {s.external ? (
                      <a href={s.href} target="_blank" rel="noreferrer" className="font-medium text-foreground underline underline-offset-2">{s.cta}</a>
                    ) : (
                      <Link href={s.href} className="font-medium text-foreground underline underline-offset-2">{s.cta}</Link>
                    )}
                  </span>
                )}
              </div>
            </li>
          ))}
        </ol>
      </CardContent>
    </Card>
  );
}

async function Overview() {
  const { db, owner } = await ownerContext();
  const now = new Date();
  const o = await getOverview(db, owner.id, now);

  return (
    <>
      <SetupCard setup={o.setup} />
      <section className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <h2 className="font-semibold">Discovery</h2>
          {o.lastRun ? (
            <Badge variant={o.lastRun.ok ? "secondary" : "destructive"}>
              Last run {o.lastRun.ok ? "OK" : "failed"} · {ago(o.lastRun.started_at, now)}
            </Badge>
          ) : (
            <Badge variant="outline">Not run yet</Badge>
          )}
        </div>
        <Tiles tiles={o.jobs} className="lg:grid-cols-5" />
      </section>

      <section className="flex flex-col gap-3">
        <h2 className="font-semibold">Applications</h2>
        <p className="-mt-2 text-sm text-muted-foreground">
          Each application is in exactly one stage. Prepared ones wait on you first; approved ones move through On their way.
        </p>
        <h3 className="text-sm font-medium text-muted-foreground">Waiting on you</h3>
        <Tiles tiles={o.waiting} />
        <h3 className="text-sm font-medium text-muted-foreground">On their way</h3>
        <Tiles tiles={o.progress} className="xl:grid-cols-6" />
      </section>

      <Card>
        <CardHeader>
          <CardTitle>Newest jobs</CardTitle>
          <CardDescription>Your latest open jobs: ones discovery found that pass your search filters.</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          {o.recent.length === 0 ? (
            <p className="text-sm text-muted-foreground">No jobs yet.</p>
          ) : (
            <Table className={cardsOnPhone.table}>
              <TableHeader>
                <TableRow>
                  <TableHead>Job</TableHead>
                  <TableHead>Company</TableHead>
                  <TableHead className="hidden sm:table-cell">Salary</TableHead>
                  <TableHead className="text-right">Found</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {o.recent.map((j) => (
                  <TableRow key={j.id}>
                    <TableCell className={cn("max-w-xs whitespace-normal", cardsOnPhone.first)}>
                      <Link href={`/app/jobs/${j.id}`} className="font-medium hover:underline">{j.title}</Link>
                    </TableCell>
                    <TableCell className="text-muted-foreground">{j.company_name}</TableCell>
                    <TableCell data-label="Salary" className="hidden tabular-nums text-muted-foreground sm:table-cell">
                      {formatSalary(j.salary_min, j.salary_max, j.salary_currency) || "—"}
                    </TableCell>
                    <TableCell data-label="Found" className="text-right text-muted-foreground">{ago(j.first_seen_at, now)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
          <div>
            <Link href="/app/jobs" className={buttonVariants({ variant: "outline", size: "sm" })}>All jobs</Link>
          </div>
        </CardContent>
      </Card>
    </>
  );
}

/** Overview: job discovery numbers, applications by stage, and the newest jobs. */
export default function OverviewPage() {
  return (
    <main className="flex flex-col gap-6">
      <LiveRefresh everyMs={30_000} />
      <h1 className="text-2xl font-semibold tracking-tight">Overview</h1>
      <Suspense fallback={<OverviewSkeleton />}>
        <Overview />
      </Suspense>
    </main>
  );
}
