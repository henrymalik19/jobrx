import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { isAdmin } from "@/server/auth/admin";
import { ownerContext } from "@/server/auth/require-owner";
import { latestDesktopVersion, newerVersion } from "@/server/modules/apply/desktop-release";
import { getRunnerControl } from "@/server/modules/apply/runner-control";
import { listRunnerStatuses, MAX_RUNNERS, runnerRunning, type RunnerStatus } from "@/server/modules/apply/runner-status";
import { ago } from "@/shared/format";
import { APP_VERSION, shortSha } from "@/shared/version";
import { TONE_BADGE } from "../../_components/status";
import { LiveRefresh } from "../../_components/live-refresh";
import { RunnerSwitch } from "./runner-switch";

const COMMITS = "https://github.com/henrymalik19/jobrx/commit/";

/** A commit as a link to it on GitHub, with its message. */
function Commit({ sha, message }: { sha: string; message: string }) {
  return (
    <span className="flex min-w-0 flex-col">
      {sha ? (
        <a href={`${COMMITS}${sha}`} target="_blank" rel="noreferrer" className="w-fit font-mono text-sm underline-offset-2 hover:underline">{shortSha(sha)}</a>
      ) : (
        <span className="font-mono text-sm">dev</span>
      )}
      {message && <span className="truncate text-sm text-muted-foreground" title={message}>{message}</span>}
    </span>
  );
}

/** Whether a running runner is current: updating by itself, stuck on something, needing a restart, or the app's version. */
function UpdateBadge({ runner, sameAsApp, latest }: { runner: RunnerStatus; sameAsApp: boolean; latest: string | null }) {
  // The desktop app: a newer version is installed from its menu.
  if (runner.appVersion && latest && newerVersion(latest, runner.appVersion)) {
    return <Badge className={TONE_BADGE.warning} title="Choose Install update in the Jobrx menu (menu bar on a Mac, tray on Windows).">{latest} is out</Badge>;
  }
  if (runner.updateBlocked) {
    return <Badge className={TONE_BADGE.warning} title={`Newer code is on GitHub, but ${runner.updateBlocked}. Pull it yourself, then restart.`}>Can&apos;t update itself</Badge>;
  }
  if (runner.behind && runner.autoUpdate) {
    return <Badge className={TONE_BADGE.info} title="It restarts on the new code once no form is open.">Updating when idle</Badge>;
  }
  if (runner.behind) return <Badge className={TONE_BADGE.warning} title="The code changed since it started.">Restart to update</Badge>;
  if (APP_VERSION.sha && !sameAsApp) {
    return (
      <Badge className={TONE_BADGE.warning} title={runner.appVersion ? "It runs other code than the app: a newer Jobrx app usually follows within the hour." : runner.autoUpdate ? "It runs other code than the app; it picks up a push within 10 minutes once nothing is open." : "It runs other code than the app."}>
        Not the app&apos;s version
      </Badge>
    );
  }
  return <Badge className={TONE_BADGE.info}>Same as the app</Badge>;
}

/** One runner: which computer, whether it's running (or turned off), the code it runs, whether it's current, and its switch. */
function RunnerBox({ runner, latest, now, off }: { runner: RunnerStatus; latest: string | null; now: Date; off: boolean }) {
  const running = runnerRunning(runner, now);
  const sameAsApp = !!APP_VERSION.sha && runner.version === APP_VERSION.sha;
  // Turned off from here, and whether the runner has gone along with it yet (it reads it within a few seconds).
  const state = !running ? { label: "Not running", tone: TONE_BADGE.muted }
    : off ? { label: runner.off ? "Turned off" : "Turning off…", tone: TONE_BADGE.warning }
    : { label: runner.off ? "Turning on…" : "Running", tone: TONE_BADGE.success };
  return (
    <div className="flex min-w-0 flex-col gap-1.5 rounded-lg border p-3">
      <span className="flex flex-wrap items-center gap-2 text-sm font-medium">
        <span className="min-w-0 truncate">{runner.machine ?? "Apply runner"}</span>
        <Badge className={state.tone}>{state.label}</Badge>
        {running && <UpdateBadge runner={runner} sameAsApp={sameAsApp} latest={latest} />}
      </span>
      <Commit sha={runner.version} message={runner.message} />
      <span className="text-xs text-muted-foreground">
        {runner.appVersion ? `Desktop app ${runner.appVersion} · ` : runner.runnerId ? "From the repo · " : ""}
        {running ? `Started ${ago(runner.startedAt, now)}` : runner.stoppedAt ? `Stopped ${ago(runner.stoppedAt, now)}` : `Last seen ${ago(runner.seenAt, now)}`}
        {running && runner.open?.length ? ` · ${runner.open.length} open` : ""}
        {runner.localChanges ? " · with uncommitted changes" : ""}
        {running && runner.autoUpdate && !runner.appVersion && runner.runnerId ? " · updates itself" : ""}
        {!runner.runnerId ? " · an older version (update it to see its computer)" : ""}
      </span>
      {runner.runnerId && (running || off) && <RunnerSwitch runnerId={runner.runnerId} machine={runner.machine ?? "this computer"} off={off} />}
    </div>
  );
}

/**
 * Versions: the commit each apply runner on your computers runs (up to MAX_RUNNERS at once), with whether it's
 * running and whether it's current, and a switch to turn it off or on. Runners stopped more than a day ago are left off.
 */
export async function VersionsCard() {
  const { db, owner } = await ownerContext();
  const now = new Date();
  const [all, latest, admin, control] = await Promise.all([listRunnerStatuses(db, owner.id, now), latestDesktopVersion(), isAdmin(db, owner.id), getRunnerControl(db, owner.id)]);
  const runners = all.filter((r) => runnerRunning(r, now) || now.getTime() - new Date(r.seenAt).getTime() < 86_400_000);
  const runningCount = runners.filter((r) => runnerRunning(r, now)).length;
  const offHere = (r: RunnerStatus) => !!r.runnerId && control.off.includes(r.runnerId);
  // A runner still turning off or on: look again until it has (it reports within a few seconds, up to a minute).
  const switching = runners.some((r) => runnerRunning(r, now) && offHere(r) !== !!r.off);
  return (
    <Card>
      {switching && <LiveRefresh everyMs={3000} />}
      <CardHeader>
        <CardTitle>Versions</CardTitle>
        {admin ? (
          <CardDescription>
            The code each apply runner runs. A push to main deploys the app in a few minutes. The runner in the
            Jobrx app runs the code it was built from: each push that changes it builds a new version, which the app offers
            within the hour. One run from the repo checks
            GitHub every 10 minutes and, once nothing is open, pulls the new code and restarts itself; one started some other way
            than <code className="rounded bg-muted px-1">pnpm worker:apply</code> needs a restart. Up to {MAX_RUNNERS} runners can run at
            once, one per computer; they never take the same application. Turn one off to stop it starting new applications
            while the others go on.
          </CardDescription>
        ) : (
          <CardDescription>
            The Jobrx app on each of your computers. When a new one is out, it offers the update in its menu. Up to{" "}
            {MAX_RUNNERS} computers can run it at once; they never take the same application. Turn one off to stop it starting
            new applications while the others go on.
          </CardDescription>
        )}
      </CardHeader>
      <CardContent className="grid gap-4 sm:grid-cols-2">
        {runners.length ? (
          runners.map((r) => <RunnerBox key={r.runnerId ?? "older"} runner={r} latest={latest} now={now} off={offHere(r)} />)
        ) : (
          <div className="flex min-w-0 flex-col gap-1.5 rounded-lg border p-3">
            <span className="text-sm font-medium">Apply runner</span>
            <span className="text-sm text-muted-foreground">Not seen yet: it reports here once started.</span>
          </div>
        )}
        {runningCount > 1 && (
          <p className="text-xs text-muted-foreground sm:col-span-2">{runningCount} of at most {MAX_RUNNERS} runners are running.</p>
        )}
      </CardContent>
    </Card>
  );
}
