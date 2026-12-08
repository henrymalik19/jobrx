// What each apply runner on your computers reports about itself: the commit it runs, when it started, when it
// was last seen, and whether the code on disk changed since it started (it runs what it loaded then, so a
// pull or a push from that folder needs a restart). Shown on Settings next to the app's own version. Each runner
// reports under its own key (apply_runner:<its id>), so several can run at once, up to MAX_RUNNERS; one from
// before that wrote apply_runner itself, and still counts.
import { z } from "zod";
import type { Db } from "@/server/db/types";
import { check, unwrap } from "@/server/core/errors";
import { putUserSetting } from "@/server/modules/settings/settings.repository";

/** The user setting a runner from before several could run wrote; each now writes `apply_runner:<its id>`. */
export const RUNNER_STATUS_KEY = "apply_runner";
/** How many runners can run at once for one person; one more stops at start and says why. */
export const MAX_RUNNERS = 3;
/** A runner not seen for this long is left off Settings (and its row removed). */
const FORGET_MS = 7 * 86_400_000;
/** Where a runner reports (its own key; the old shared one without an id). */
export const runnerStatusKey = (runnerId?: string) => (runnerId ? `${RUNNER_STATUS_KEY}:${runnerId}` : RUNNER_STATUS_KEY);
/** Where the desktop app (the runner in your menu bar) is downloaded, for Mac and Windows. */
export const DESKTOP_DOWNLOAD_URL = "https://github.com/henrymalik19/jobrx/releases/latest";
/** The runner reports every minute while running: one not seen for longer than this isn't running. */
export const RUNNER_OFFLINE_MS = 3 * 60_000;

/** What the runner reports. */
export const runnerStatusSchema = z.object({
  /** The commit it runs ("" when it couldn't tell). */
  version: z.string(),
  message: z.string(),
  /** Changes in the folder not committed when it started. */
  localChanges: z.boolean(),
  startedAt: z.string(),
  seenAt: z.string(),
  /** The folder's code moved on since it started: a restart runs the new code. */
  behind: z.boolean(),
  /** When it stopped (Ctrl+C); null while running. */
  stoppedAt: z.string().nullable(),
  /** It updates itself (pulls main and restarts once nothing is open); absent from runners before this. */
  autoUpdate: z.boolean().optional(),
  /** Newer code is on GitHub but it won't pull it, and why (uncommitted changes, say); null when nothing's in the way. */
  updateBlocked: z.string().nullable().optional(),
  /** Paused from the app (no new applications start); absent from runners before this. */
  paused: z.boolean().optional(),
  /** This runner turned off from the app (the others go on); absent from runners before this. */
  off: z.boolean().optional(),
  /** LinkedIn paused from the app. */
  linkedinPaused: z.boolean().optional(),
  /** The desktop app's version (0.1.3) when it runs in the app; absent from a runner started from the repo. */
  appVersion: z.string().optional(),
  /** This runner's id (kept on its computer), and that computer's name; absent from runners before several could run. */
  runnerId: z.string().optional(),
  machine: z.string().optional(),
  /** The applications it has open (filling, or waiting for you): no other runner hands these back. */
  open: z.array(z.string()).optional(),
});
/** One report, as saved. */
export type RunnerStatus = z.infer<typeof runnerStatusSchema>;

/** Saves what a runner reports, under its own key. */
export async function reportRunnerStatus(db: Db, userId: string, status: RunnerStatus): Promise<void> {
  await putUserSetting(db, userId, runnerStatusKey(status.runnerId), status);
}

/** Every runner seen in the last week, the most recently seen first (older rows are removed). */
export async function listRunnerStatuses(db: Db, userId: string, now = new Date()): Promise<RunnerStatus[]> {
  const rows = unwrap(
    await db.from("user_settings").select("key, value").eq("user_id", userId).or(`key.eq.${RUNNER_STATUS_KEY},key.like.${RUNNER_STATUS_KEY}:*`),
    "list runners",
  );
  const all = rows.flatMap((r) => {
    const parsed = runnerStatusSchema.safeParse(r.value);
    return parsed.success ? [{ key: r.key, status: parsed.data }] : [];
  });
  // Gone: not seen for a week, or the shared row of a runner from before each had its own, once it isn't running
  // (it updated to a version that reports under its own key, so it shows up there).
  const old = all
    .filter((r) => now.getTime() - new Date(r.status.seenAt).getTime() > FORGET_MS || (r.key === RUNNER_STATUS_KEY && !runnerRunning(r.status, now)))
    .map((r) => r.key);
  if (old.length) check(await db.from("user_settings").delete().eq("user_id", userId).in("key", old), "forget old runners");
  return all
    .filter((r) => !old.includes(r.key))
    .map((r) => r.status)
    .sort((a, b) => b.seenAt.localeCompare(a.seenAt));
}

/** The runner seen last (running ones first), or null when none ever reported. */
export async function getRunnerStatus(db: Db, userId: string, now = new Date()): Promise<RunnerStatus | null> {
  const all = await listRunnerStatuses(db, userId, now);
  return all.find((s) => runnerRunning(s, now)) ?? all[0] ?? null;
}

/** The other runners running now (not `runnerId`), for the limit and for what they have open. */
export async function otherRunnersRunning(db: Db, userId: string, runnerId: string, now = new Date()): Promise<RunnerStatus[]> {
  return (await listRunnerStatuses(db, userId, now)).filter((s) => s.runnerId !== runnerId && runnerRunning(s, now));
}

/** Whether the runner is running now, by its last report. */
export const runnerRunning = (s: RunnerStatus, now: Date) => !s.stoppedAt && now.getTime() - new Date(s.seenAt).getTime() < RUNNER_OFFLINE_MS;
