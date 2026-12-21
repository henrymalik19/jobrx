import Link from "next/link";
import { Suspense } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { isAdmin } from "@/server/auth/admin";
import { ownerContext } from "@/server/auth/require-owner";
import { loadPlatforms } from "@/server/modules/apply/apply.service";
import { getPublicHandle, isPublicPageEnabled } from "@/server/modules/public-page/public-page.service";
import { TONE_BADGE } from "../../_components/status";
import { setLinkedInResumeAction, setPlatformModeAction, setPublicPageAction } from "./actions";
import { usesLinkedInResume } from "@/server/modules/apply/linkedin-resume";
import { FormSkeleton } from "../../_components/skeletons";
import { HandleForm } from "./handle-form";
import { VersionsCard } from "./versions-card";
import { OutreachForm } from "./outreach-form";
import { FREE_NOTES_PER_MONTH, getOutreachSettings, NOTE_MAX, notesThisMonth, RECRUITERS_PER_WEEK_MAX } from "@/server/modules/outreach/linkedin-outreach";
import { PhoneAlerts } from "./phone-alerts";
import { DigestForm } from "./digest-form";
import { EmailTrackingSetting } from "./email-tracking";
import { formatTime, getDigestSettings } from "@/server/modules/notifications/notifications.service";
import { getUserSetting } from "@/server/modules/settings/settings.service";
import { listPushDevices, vapidKeys } from "@/server/modules/notifications/push";
import { cardsOnPhone } from "@/app/(signed-in)/_components/data-table";
import { cn } from "@/shared/cn";
import { DESKTOP_DOWNLOAD_URL } from "@/server/modules/apply/runner-status";

async function PhoneAlertsSetting() {
  const { db, owner } = await ownerContext();
  const devices = await listPushDevices(db, owner.id);
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          Phone alerts <Badge variant={devices.length ? "secondary" : "outline"}>{devices.length ? `On for ${devices.length}` : "Off"}</Badge>
        </CardTitle>
        <CardDescription>
          A buzz when the runner is waiting for you or stuck, or an interview invite or a reply arrives. Everything else stays in the bell.
          Turn it on in each browser you want them in; on an iPhone, add Jobrx to your home screen first.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <PhoneAlerts publicKey={vapidKeys()?.publicKey ?? null} />
        {devices.length > 0 && (
          <ul className="flex flex-col gap-1 text-sm text-muted-foreground">
            {devices.map((d) => (
              <li key={d.endpoint}>{d.device || "A browser"} · since {new Date(d.createdAt).toLocaleDateString()}</li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}

/** Where the daily email goes: the address set for it, else the job inbox, else the one you sign in with. */
async function digestAddress(db: Awaited<ReturnType<typeof ownerContext>>["db"], userId: string, to: string | null, email: string | null): Promise<string | null> {
  if (to) return to;
  const inbox = (await getUserSetting(db, userId, "job_inbox")) as { address?: unknown } | null;
  return typeof inbox?.address === "string" ? inbox.address : email;
}

async function EmailTracking() {
  const { owner } = await ownerContext();
  return <EmailTrackingSetting userId={owner.id} />;
}

async function DigestSetting() {
  const { db, owner } = await ownerContext();
  const settings = await getDigestSettings(db, owner.id);
  const to = await digestAddress(db, owner.id, settings.to, owner.email ?? null);
  const on = settings.digest === "daily";
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          Daily email <Badge variant={on ? "secondary" : "outline"}>{on ? `${formatTime(settings.digest_time)}` : "Off"}</Badge>
        </CardTitle>
        <CardDescription>
          One email a day{to ? <> to <span className="font-medium text-foreground">{to}</span></> : null}: replies, interview invites and
          applications sent since the last one, and what&apos;s waiting on you. Skipped on days with nothing new. Live updates still come in the bell
          and on your phone.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <DigestForm digest={settings.digest} time={settings.digest_time} timezone={settings.timezone} zones={Intl.supportedValuesOf("timeZone")} />
      </CardContent>
    </Card>
  );
}

async function PublicPageSetting() {
  const { db, owner } = await ownerContext();
  const [enabled, handle] = await Promise.all([isPublicPageEnabled(db, owner.id), getPublicHandle(db, owner.id)]);

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          Public status page <Badge variant={enabled ? "secondary" : "outline"}>{enabled ? "On" : "Off"}</Badge>
        </CardTitle>
        <CardDescription>
          A read-only page at your own address showing jobs scanned, applications sent, responses and interviews, with each
          sent application&apos;s role, company, date and status. Nothing before you send an application appears, and no
          notes, answers or resumes are ever shown. Search engines are told not to index it.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <HandleForm handle={handle} />
        <div className="flex flex-wrap items-center gap-3">
          <form action={setPublicPageAction}>
            <input type="hidden" name="enabled" value={String(!enabled)} />
            <Button type="submit" variant={enabled ? "outline" : "default"} disabled={!enabled && !handle} title={!handle ? "Pick an address first." : undefined}>
              {enabled ? "Turn off" : "Turn on"}
            </Button>
          </form>
          {enabled && handle && (
            <Link href={`/u/${handle}`} target="_blank" className="text-sm underline">View your page</Link>
          )}
        </div>
      </CardContent>
    </Card>
  );
}

const ATS_LABEL: Record<string, string> = { greenhouse: "Greenhouse", ashby: "Ashby", lever: "Lever", linkedin: "LinkedIn", paraform: "Paraform" };
/** Job sites the runner can't fill yet, listed so it's clear what's covered. */
const COMING: string[] = [];

async function ApplyRunnerSetting() {
  const { db, owner } = await ownerContext();
  const [platforms, admin] = await Promise.all([loadPlatforms(db, owner.id), isAdmin(db, owner.id)]);
  const required = platforms[0]?.required ?? 3;
  return (
    <Card>
      <CardHeader>
        <CardTitle>Apply runner</CardTitle>
        <CardDescription>
          Runs on your computer in the Jobrx app (
          <a href={DESKTOP_DOWNLOAD_URL} target="_blank" rel="noreferrer" className="underline underline-offset-2">download it for Mac or Windows</a>
          {admin && <>, or run <code className="rounded bg-muted px-1">pnpm worker:apply</code> from the repo</>}) and fills approved
          applications in Chrome, one job site at a time. Supervised: it fills and you click Submit. After {required} submits in
          a row where you changed nothing, you can let it submit itself. A change or a failure puts it back on supervised.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <Table className={cardsOnPhone.table}>
          <TableHeader>
            <TableRow>
              <TableHead>Job site</TableHead>
              <TableHead>Submits</TableHead>
              <TableHead>Clean submits in a row</TableHead>
              <TableHead className="text-right"><span className="sr-only">Change</span></TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {platforms.map((p) => {
              const done = Math.min(p.streak, p.required);
              return (
                <TableRow key={p.ats}>
                  <TableCell className={cn("font-medium", cardsOnPhone.first)}>{ATS_LABEL[p.ats] ?? p.ats}</TableCell>
                  <TableCell data-label="Submits">
                    <Badge className={p.mode === "auto" ? TONE_BADGE.success : TONE_BADGE.info}>{p.mode === "auto" ? "By itself" : "After you check (supervised)"}</Badge>
                  </TableCell>
                  <TableCell data-label="Clean submits in a row">
                    <div className="flex items-center gap-2" title={p.canAuto ? "Earned: it may submit by itself." : `${p.required - done} more to go.`}>
                      <div className="h-1.5 w-20 overflow-hidden rounded-full bg-muted">
                        <div className={p.canAuto ? "h-full bg-success" : "h-full bg-info"} style={{ width: `${(done / p.required) * 100}%` }} />
                      </div>
                      <span className="text-sm tabular-nums text-muted-foreground">{done}/{p.required}</span>
                    </div>
                  </TableCell>
                  <TableCell className="text-right">
                    <form action={setPlatformModeAction} className="flex flex-col items-end gap-1">
                      <input type="hidden" name="ats" value={p.ats} />
                      <input type="hidden" name="mode" value={p.mode === "auto" ? "supervised" : "auto"} />
                      {/* A disabled button can't be focused or show a tooltip, so its reason is text it points to. */}
                      <Button
                        type="submit"
                        size="sm"
                        variant={p.mode === "auto" ? "outline" : "default"}
                        disabled={p.mode !== "auto" && !p.canAuto}
                        aria-describedby={p.mode !== "auto" && !p.canAuto ? `unlock-${p.ats}` : undefined}
                      >
                        {p.mode === "auto" ? "Back to supervised" : "Let it submit"}
                      </Button>
                      {p.mode !== "auto" && !p.canAuto && (
                        <span id={`unlock-${p.ats}`} className="text-xs text-muted-foreground">
                          Unlocks after {p.required} clean submits in a row.
                        </span>
                      )}
                    </form>
                  </TableCell>
                </TableRow>
              );
            })}
            {COMING.filter((ats) => !platforms.some((p) => p.ats === ats)).map((ats) => (
              <TableRow key={ats} className="text-muted-foreground">
                <TableCell className={cardsOnPhone.first}>{ATS_LABEL[ats]}</TableCell>
                <TableCell data-label="Submits" colSpan={3}>Not filled yet: approved applications wait in Approved, or you apply on the site.</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  );
}

/** LinkedIn outreach after you apply: who the runner looks for, and the note and message it fills in. */
async function LinkedInOutreachSetting() {
  const { db, owner } = await ownerContext();
  const [settings, notes] = await Promise.all([getOutreachSettings(db, owner.id), notesThisMonth(db, owner.id, new Date())]);
  const on = settings.hiring_manager || settings.recruiter;
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          LinkedIn outreach after you apply <Badge variant="outline">{on ? "On" : "Off"}</Badge>
        </CardTitle>
        <CardDescription>
          After an application is sent, the runner looks on LinkedIn for the people below and fills in a connection request
          on their profile when you ask; you press Send. Once they accept, your message is ready the same way. Notes left
          this month: {notes.left} of {FREE_NOTES_PER_MONTH}.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <OutreachForm
          hiringManager={settings.hiring_manager}
          recruiter={settings.recruiter}
          note={settings.note}
          message={settings.message}
          followUpNote={settings.follow_up_note}
          followUpMessage={settings.follow_up_message}
          followUpDays={settings.follow_up_days}
          recruiters={{
            on: settings.recruiters, perWeek: settings.recruiters_per_week, agencies: settings.recruiters_agencies,
            always: settings.recruiters_always, never: settings.recruiters_never, message: settings.recruiter_message, perWeekMax: RECRUITERS_PER_WEEK_MAX,
          }}
          noteMax={NOTE_MAX}
        />
      </CardContent>
    </Card>
  );
}

/** Which resume LinkedIn applications send: one tailored to each job (default), or the one on LinkedIn. */
async function LinkedInResumeSetting() {
  const { db, owner } = await ownerContext();
  const onFile = await usesLinkedInResume(db, owner.id);
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          LinkedIn resume <Badge variant="outline">{onFile ? "The one on LinkedIn" : "Tailored to each job"}</Badge>
        </CardTitle>
        <CardDescription>
          {onFile
            ? "LinkedIn applications send the resume you keep on LinkedIn (its most recent), and aren't tailored: no wait and no Claude cost. You can still make a tailored one for a job on its page."
            : "Each LinkedIn application gets a resume tailored to the job, uploaded on the form's resume page (LinkedIn keeps the ones you upload)."}
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form action={setLinkedInResumeAction}>
          <input type="hidden" name="onFile" value={onFile ? "false" : "true"} />
          <Button type="submit" size="sm" variant="outline">
            {onFile ? "Tailor a resume for each job" : "Use the resume on LinkedIn"}
          </Button>
        </form>
      </CardContent>
    </Card>
  );
}

/** Settings: account-level switches (public status page, apply runner trust). */
export default function SettingsPage() {
  return (
    <main className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold tracking-tight">Settings</h1>
      <Suspense fallback={<FormSkeleton cards={2} />}>
        <EmailTracking />
        <DigestSetting />
        <PhoneAlertsSetting />
        <PublicPageSetting />
        <ApplyRunnerSetting />
        <LinkedInResumeSetting />
        <LinkedInOutreachSetting />
        <VersionsCard />
      </Suspense>
    </main>
  );
}
