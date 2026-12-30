// Apply runner: runs on your own computer, never on Railway. Signs in as you,
// so it sees only your applications, and fills approved ones in a visible
// Chrome window. On a supervised platform you click Submit; it records the
// evidence and marks the application submitted.
//   pnpm worker:apply          (reads .env.local, then .env.apply if present)
// Needs SUPABASE_URL and SUPABASE_ANON_KEY. The first run asks for your email
// and password; only the refreshable session is kept, in data/apply-session.json.
// Chrome uses its own profile in data/apply-chrome, so sign-ins you make there stay.
// Chrome opens when there's an application to fill and closes again once nothing
// is left open for you (a submitted tab closes 10 seconds after the thank-you page).
// Forms are filled one at a time, each in its own tab; a filled one waits there for you
// while the next is filled, up to MAX_OPEN at once, so one you haven't got to blocks nothing.
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { createClient } from "@supabase/supabase-js";
import { chromium, type BrowserContext, type Page } from "playwright-core";
import { resumeSaver } from "./resume-files";
import { createOutreach } from "./outreach-runner";
import type { Database } from "@/server/db/database.types";
import type { Db } from "@/server/db/types";
import { ashbyDriver } from "@/server/integrations/browser/ashby-driver";
import { greenhouseDriver } from "@/server/integrations/browser/greenhouse-driver";
import { leverDriver } from "@/server/integrations/browser/lever-driver";
import { linkedinDriver } from "@/server/integrations/browser/linkedin-driver";
import { paraformDriver } from "@/server/integrations/browser/paraform-driver";
import { linkedinBlocked, searchLinkedIn, searchWindowHours } from "@/server/integrations/browser/linkedin-search";
import { getJobFilter, getMatchCriteria } from "@/server/modules/criteria/criteria.service";
import { claimLinkedInSearch, lastLinkedInSearch, LINKEDIN_SEARCH_MS, searchDue, setLinkedInSearch } from "@/server/modules/discovery/linkedin-search-turn";
import { notify, relayPushesThrough } from "@/server/modules/notifications/in-app";
import { LIVE_SHOT_MS, liveViewWanted, removeLiveShot, uploadLiveShot } from "@/server/modules/apply/live-view";
import type { LinkedInJob } from "@/server/modules/discovery/linkedin-jobs";
import { recordRun } from "@/server/integrations/browser/run-recorder";
import { codeInbox, imapReader } from "@/server/integrations/email/code-inbox";
import { readForwarded } from "@/server/modules/inbound/inbound.service";
import { claimApplication, listReadyBriefs, listReadyToApply, setApplyStep } from "@/server/modules/apply/apply.repository";
import { greenhouseExtras, type HomePlace, type Schooling, type WorkRole } from "@/server/modules/apply/fill-plan";
import { usStateName } from "@/server/modules/criteria/places";
import { APPLY_ATS, applyOne, handBackUnfinished, type ApplyDeps } from "@/server/modules/apply/apply.service";
import { saveApplyRun, type RunFile } from "@/server/modules/apply/apply-runs";
import { parseApplyEnv } from "@/shared/env";
import { shortSha } from "@/shared/version";
import { egressSummary, meteredFetch } from "@/shared/egress-meter";
import { MAX_RUNNERS, otherRunnersRunning, reportRunnerStatus, type RunnerStatus } from "@/server/modules/apply/runner-status";
import { CONTROL_POLL_MS, getRunnerControl, runnerHeld, setRunnerOff, setRunnerPaused, newFills, newFormActions, reportLeftFields, runnerControlSchema, type FormAction, type LeftField, type RunnerControl } from "@/server/modules/apply/runner-control";
import { checkForUpdate, pullUpdate, RESTART_EXIT } from "./apply-update";
import { desktopPort, SIGNED_OUT_EXIT, TOO_MANY_EXIT, type RunnerMessage, type WaitingForm } from "./runner-messages";
import { afterControlChange, afterUpdateCheck, idleForUpdate, linkedinMayStart as linkedinAllowed, maySearchLinkedIn, mayStartAnother, searchAgainSoon, signInTabState, type LinkedInState } from "./runner-decisions";
import { execFileSync } from "node:child_process";

/** Started by the desktop app (desktop/), which signs you in, restarts it and updates it: no git, no terminal. */
const DESKTOP = process.env.JOBRX_DESKTOP === "1";
/** The channel to the desktop app, when it started this runner. */
const port = DESKTOP ? desktopPort() : null;
const tell = (message: RunnerMessage) => port?.postMessage(message);

/** Git's answer in this folder, or "" when there's no git (or no repository). */
const git = (...args: string[]) => {
  try {
    return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
};

// The desktop app keeps it in its own folder (Application Support on a Mac, AppData on Windows).
const DATA = process.env.JOBRX_DATA_DIR ? path.resolve(process.env.JOBRX_DATA_DIR) : path.resolve("data");
const SESSION_FILE = path.join(DATA, "apply-session.json");
const POLL_MS = 20_000;
/** How often LinkedIn outreach looks at what you asked from the app (Fill in, Send). */
const OUTREACH_POLL_MS = 5_000;
/** How often it asks GitHub for newer code (self-update). */
const UPDATE_CHECK_MS = 10 * 60_000;
/** How many applications can be open at once: one filling, the rest filled and waiting for you. */
const MAX_OPEN = 4;
/** The most new LinkedIn jobs read per role in a search (each of your first 3 target roles is searched). */
const LINKEDIN_PER_ROLE = 15;
/** How long a submitted tab stays open, so the thank-you page can be seen. */
const SUBMITTED_TAB_MS = 10_000;

const log = (line: string) => {
  const stamped = `[${new Date().toLocaleTimeString()}] ${line}`;
  if (port) tell({ type: "log", line: stamped });
  else console.log(stamped);
};

/** This runner's id, made once and kept on this computer (runners on several computers each have their own). */
async function ownRunnerId(): Promise<string> {
  const file = path.join(DATA, "runner-id");
  const kept = (await readFile(file, "utf8").catch(() => "")).trim();
  if (kept) return kept;
  const id = randomUUID();
  await mkdir(DATA, { recursive: true });
  await writeFile(file, id);
  return id;
}

/** Supabase auth storage backed by one JSON file, so the session survives restarts. */
function fileStorage() {
  const read = async (): Promise<Record<string, string>> => JSON.parse(await readFile(SESSION_FILE, "utf8").catch(() => "{}"));
  return {
    getItem: async (key: string) => (await read())[key] ?? null,
    setItem: async (key: string, value: string) => {
      await mkdir(DATA, { recursive: true });
      await writeFile(SESSION_FILE, JSON.stringify({ ...(await read()), [key]: value }), { mode: 0o600 });
    },
    removeItem: async (key: string) => {
      const all = await read();
      delete all[key];
      await writeFile(SESSION_FILE, JSON.stringify(all), { mode: 0o600 });
    },
  };
}

/** Asks for email and password in the terminal; the password isn't echoed. */
async function askLogin(): Promise<{ email: string; password: string }> {
  let muted = false;
  const output = new Writable({
    write(chunk, _enc, done) {
      if (!muted) process.stdout.write(chunk);
      done();
    },
  });
  // One interface for both answers, so piped input isn't consumed by the first.
  const rl = createInterface({ input: process.stdin, output, terminal: process.stdin.isTTY });
  const email = await rl.question("Email: ");
  const pending = rl.question("Password: ");
  muted = true;
  const password = await pending;
  rl.close();
  process.stdout.write("\n");
  return { email: email.trim(), password };
}

/** Signs in with the saved session, or asks for email and password once. */
async function signIn(db: Db): Promise<string> {
  const { data, error } = await db.auth.getUser();
  if (data.user) return data.user.id;
  if (DESKTOP) {
    // Offline (no answer at all) isn't signed out: the desktop app starts it again in a while.
    if (error && !error.status) throw new Error(`couldn't reach Jobrx to sign in: ${error.message}`);
    // The desktop app has its own sign-in window: it asks you, then starts the runner again.
    process.exit(SIGNED_OUT_EXIT);
  }
  console.log("Sign in to Jobrx (asked once; only the session is saved).");
  const { email, password } = await askLogin();
  const res = await db.auth.signInWithPassword({ email, password });
  if (res.error || !res.data.user) throw new Error(`sign in failed: ${res.error?.message ?? "no user"}`);
  return res.data.user.id;
}

/** Your name (for the resume file name), where you live (Country and Location fields) and your first education. */
async function profileBasics(db: Db, userId: string): Promise<{ name: string; email: string | null; home: HomePlace; school: Schooling | null; role: WorkRole | null }> {
  const [{ data }, { data: edu }, { data: job }] = await Promise.all([
    db.from("profiles").select("first_name, last_name, email, city, state").eq("user_id", userId).maybeSingle(),
    db.from("educations").select("institution, degree, field_of_study, start_year, end_year").eq("user_id", userId)
      .order("sort_order").order("end_year", { ascending: false, nullsFirst: true }).limit(1).maybeSingle(),
    // The most recent job: a current one first, then by start date.
    db.from("employments").select("employer, title, start_date, end_date, is_current").eq("user_id", userId)
      .order("is_current", { ascending: false }).order("start_date", { ascending: false }).limit(1).maybeSingle(),
  ]);
  return {
    name: [data?.first_name, data?.last_name].filter(Boolean).join(" ") || "Resume",
    email: data?.email ?? null,
    home: { city: data?.city ?? null, stateName: usStateName(data?.state), country: "United States" },
    school: edu ? { institution: edu.institution, degree: edu.degree, fieldOfStudy: edu.field_of_study, startYear: edu.start_year, endYear: edu.end_year } : null,
    role: job ? { employer: job.employer, title: job.title, startDate: job.start_date, endDate: job.end_date, isCurrent: job.is_current } : null,
  };
}

/** Whether mail forwarded to your Jobrx address has arrived (forwarding works), as you can read it. */
async function forwardingWorks(db: Db): Promise<boolean> {
  const { data } = await db.from("inbound_emails").select("id").limit(1);
  return (data?.length ?? 0) > 0;
}

/** Your job inbox's address (the job_inbox setting), where forms email security codes. */
async function jobInboxAddress(db: Db, userId: string): Promise<string | null> {
  const { data } = await db.from("user_settings").select("value").eq("user_id", userId).eq("key", "job_inbox").maybeSingle();
  const address = (data?.value as { address?: unknown } | null)?.address;
  return typeof address === "string" ? address : null;
}

/**
 * Uploads a run record (its log, screenshots and the form's HTML) for the application's page.
 * Best effort: the local copy stays either way.
 */
async function uploadRunWith(
  db: Db,
  who: { userId: string; userName: string },
  dir: string,
  app: { id: string; job: { title: string; company_name: string } },
  startedAt: Date,
  outcome: string,
) {
  try {
    const names = (await readdir(dir)).sort();
    const files: RunFile[] = await Promise.all(names.map(async (name) => ({ name, bytes: new Uint8Array(await readFile(path.join(dir, name))) })));
    await saveApplyRun(db, { ...who, applicationId: app.id, jobTitle: app.job.title, companyName: app.job.company_name, startedAt, outcome, files });
  } catch (err) {
    log(`${app.id}: couldn't upload the run record: ${(err as Error).message}`);
  }
}

async function main() {
  const env = parseApplyEnv(process.env);
  const db: Db = createClient<Database>(env.SUPABASE_URL, env.SUPABASE_ANON_KEY, {
    auth: { storage: fileStorage(), persistSession: true, autoRefreshToken: true, storageKey: "apply-runner" },
    // Counts what it downloads (Supabase egress): a big answer is logged, and the totals every hour.
    global: { fetch: meteredFetch("runner", log) },
  });
  setInterval(() => egressSummary().forEach((line) => log(line)), 60 * 60_000).unref();
  const userId = await signIn(db);
  // Several runners can run (one per computer), up to MAX_RUNNERS: one more stops here and says which are running.
  const runnerId = await ownRunnerId();
  const machine = hostname();
  const others = await otherRunnersRunning(db, userId, runnerId).catch(() => []);
  if (others.length >= MAX_RUNNERS) {
    const why = `${others.length} runners are already running on your account, the most there can be (${others.map((o) => o.machine ?? "an older one").join(", ")}). Quit one of them, then start this one again.`;
    log(why);
    tell({ type: "notice", title: "Runner not started", body: why });
    process.exit(TOO_MANY_EXIT);
  }
  const { name, email, home, school, role } = await profileBasics(db, userId);
  // Required fields a form still has empty: the web app answers them from your profile with Claude.
  /** Asks the app (signed in as you) for something only the server can do, like a Claude call. */
  const askApp = async <T,>(path: string, input: unknown, timeoutMs = 60_000): Promise<T> => {
    const token = (await db.auth.getSession()).data.session?.access_token;
    if (!token) throw new Error("not signed in");
    const res = await fetch(new URL(path, env.APPLY_APP_URL), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify(input),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`the app answered ${res.status}`);
    return (await res.json()) as T;
  };
  // Phone alerts for what the runner reports (waiting for you, stuck): the app sends them, with keys the runner hasn't got.
  relayPushesThrough(async (notificationId) => {
    await askApp("/api/runner/push", { notificationId });
  });
  const mapFields: NonNullable<ApplyDeps["mapFields"]> = async (input) =>
    (await askApp<{ answers: Awaited<ReturnType<NonNullable<ApplyDeps["mapFields"]>>> }>("/api/runner/map-fields", input)).answers;
  const alternatives: NonNullable<ApplyDeps["alternatives"]> = async (input) =>
    (await askApp<{ alternatives: string[] }>("/api/runner/alternatives", input)).alternatives;
  const askInApp: NonNullable<ApplyDeps["askInApp"]> = async (applicationId, questions) =>
    (await askApp<{ status: string }>("/api/runner/form-questions", { applicationId, questions })).status;
  const postingClosed: NonNullable<ApplyDeps["postingClosed"]> = async (applicationId) => {
    await askApp<{ closed: boolean }>("/api/runner/posting-closed", { applicationId });
  };
  // A resume made again with Claude when it's out of date takes up to a couple of minutes.
  const refreshResume: NonNullable<ApplyDeps["refreshResume"]> = async (applicationId) => {
    await askApp<{ made: string | null }>("/api/runner/resume", { applicationId }, 130_000);
  };
  const saveApplyLimit: NonNullable<ApplyDeps["saveApplyLimit"]> = async (applicationId, said) => {
    await askApp<{ rule: unknown }>("/api/runner/apply-limit", { applicationId, said: said.slice(0, 1000) });
  };
  const uploadRun = (dir: string, app: { id: string; job: { title: string; company_name: string } }, startedAt: Date, outcome: string) =>
    uploadRunWith(db, { userId, userName: name }, dir, app, startedAt, outcome);
  // What an earlier run (or a crash) left mid-way goes to Runner stuck: not what another running runner has open,
  // nor anything taken in the last 2 minutes (its runner may not have said so yet). A runner from before several
  // could run doesn't say what it has open, so while one is running nothing is handed back here.
  const stale = others.some((o) => !o.runnerId)
    ? 0
    : await handBackUnfinished(db, userId, { othersOpen: new Set(others.flatMap((o) => o.open ?? [])), changedBefore: new Date(Date.now() - 2 * 60_000) });
  // Nothing is open yet: what an earlier run here said was left on its forms is gone with them.
  await reportLeftFields(db, userId, {}, runnerId).catch(() => undefined);
  if (stale) log(`moved ${stale} application(s) an earlier run left mid-way to Runner stuck`);

  let browser: BrowserContext | null = null;
  /** Chrome, opened if it isn't (closed by the runner, by you, or with its last tab, it opens again). */
  const chrome = async (): Promise<BrowserContext> => {
    if (browser) return browser;
    const ctx = await chromium.launchPersistentContext(path.join(DATA, "apply-chrome"), { channel: "chrome", headless: false, viewport: null });
    ctx.on("close", () => {
      if (browser === ctx) browser = null;
    });
    browser = ctx;
    return ctx;
  };
  /** A tab for the next form: the blank one Chrome opens with, or a new one. */
  const newTab = async (): Promise<Page> => {
    const ctx = await chrome();
    return ctx.pages().find((p) => p.url() === "about:blank") ?? ctx.newPage();
  };
  /** Closes Chrome when every tab is closed or blank: nothing is being filled or left for you. */
  const closeIfIdle = async () => {
    if (!browser || browser.pages().some((p) => !p.isClosed() && p.url() !== "about:blank")) return;
    await browser.close().catch(() => undefined);
    browser = null;
  };
  const files = path.join(tmpdir(), "job-search-autopilot-apply");
  await mkdir(files, { recursive: true });
  const saveResume = resumeSaver(files);

  // What it reports about itself (Settings shows it): the code it loaded at start, which it keeps running.
  const startedAt = new Date().toISOString();
  // The desktop app says which code it was built from; a folder says it with git.
  const status: RunnerStatus = {
    version: DESKTOP ? (process.env.JOBRX_VERSION ?? "") : git("rev-parse", "HEAD"),
    message: (DESKTOP ? (process.env.JOBRX_VERSION_MESSAGE ?? "") : git("log", "-1", "--format=%s")).slice(0, 200),
    localChanges: !DESKTOP && git("status", "--porcelain", "--untracked-files=no") !== "",
    startedAt,
    seenAt: startedAt,
    behind: false,
    stoppedAt: null,
    // Under pnpm worker:apply (its launcher starts it again after an update) unless turned off, or the desktop
    // app (which starts it again after a restart; its own updates come with the app).
    autoUpdate: DESKTOP || (process.env.APPLY_SUPERVISED === "1" && env.APPLY_SELF_UPDATE === "1"),
    updateBlocked: null,
    runnerId,
    machine,
    open: [],
    ...(DESKTOP && process.env.JOBRX_APP_VERSION ? { appVersion: process.env.JOBRX_APP_VERSION } : {}),
  };
  let lastReport = 0;
  /** Reports it's running (once a minute), noticing when the folder's code moved on since it started. */
  const heartbeat = async () => {
    if (Date.now() - lastReport < 60_000) return;
    lastReport = Date.now();
    const now = DESKTOP ? "" : git("rev-parse", "HEAD");
    if (!status.behind && status.version && now && now !== status.version) {
      status.behind = true;
      log(status.autoUpdate
        ? `the code changed since the runner started (now ${shortSha(now)}); it restarts on it once nothing is open`
        : `the code changed since the runner started (now ${shortSha(now)}); restart it (Ctrl+C, then pnpm worker:apply) to run the new code`);
    }
    status.seenAt = new Date().toISOString();
    status.open = [...open];
    status.paused = control.paused;
    status.off = control.off.includes(runnerId);
    status.linkedinPaused = control.linkedin_paused;
    await reportRunnerStatus(db, userId, status).catch(() => undefined);
  };

  /** The update step waiting for the runner to be idle (pull, or restart), from the last check. */
  let update: "pull" | "restart" | null = null;
  /** LinkedIn outreach after you apply (set up once LinkedIn work is); null when LinkedIn is off. */
  let outreach: ReturnType<typeof createOutreach> | null = null;
  let lastUpdateCheck = 0;
  /** Every 10 minutes: asks GitHub for newer code (see checkForUpdate); logs a reason it won't pull once. */
  const checkUpdate = async () => {
    // The desktop app checks for its own updates.
    if (DESKTOP || !status.autoUpdate || Date.now() - lastUpdateCheck < UPDATE_CHECK_MS) return;
    lastUpdateCheck = Date.now();
    const step = await checkForUpdate(status.version).catch((err) => {
      log(`update: couldn't check: ${(err as Error).message.split("\n")[0]}`);
      return null;
    });
    if (!step) return;
    const next = afterUpdateCheck(step, { update, updateBlocked: status.updateBlocked, behind: status.behind });
    next.logs.forEach(log);
    ({ update, updateBlocked: status.updateBlocked, behind: status.behind } = next);
  };
  /** Updates and restarts when an update is waiting and nothing is open: no form, search or sign-in tab. */
  const updateIfIdle = async () => {
    if (!idleForUpdate({ update, open: open.size, waiting: waiting.size + (outreach?.openCount() ?? 0), searching: !!searching || !!outreach?.busy(), signInTab: !!signInTab })) return;
    if (update === "pull") {
      log("update: pulling the newer code");
      const failed = await pullUpdate(log);
      if (failed) {
        // Stays on the code it runs; the next check tries again.
        log(`update: ${failed}`);
        update = null;
        status.updateBlocked = failed;
        return;
      }
    }
    await shutdown("updating: restarting on the new code", RESTART_EXIT);
  };

  let stopping = false;
  /**
   * Hands back anything open, closes Chrome and exits. A stop (Ctrl+C) says it stopped; an update restart
   * doesn't, as the launcher starts it again right away.
   */
  const shutdown = async (why: string, code = 0) => {
    stopping = true;
    log(open.size ? `${why}: moving ${open.size === 1 ? "the open application" : `the ${open.size} open applications`} to Runner stuck` : why);
    // Only its own: other runners' forms stay with them.
    const moved = await handBackUnfinished(db, userId, { only: open }).catch((err) => {
      log(`couldn't hand back: ${(err as Error).message}`);
      return 0;
    });
    if (moved) log(`moved ${moved} application(s) to Runner stuck`);
    const at = new Date().toISOString();
    await reportRunnerStatus(db, userId, { ...status, seenAt: at, stoppedAt: code === RESTART_EXIT ? null : at }).catch(() => undefined);
    await outreach?.stop().catch(() => undefined);
    await rm(files, { recursive: true, force: true }).catch(() => undefined);
    await (browser as BrowserContext | null)?.close().catch(() => undefined);
    log(code === RESTART_EXIT ? "apply runner restarting" : "apply runner stopped");
    process.exit(code);
  };
  // Stopping hands back the open application right away (it may be waiting up to an hour for you),
  // closes Chrome and exits; a second Ctrl+C exits without waiting.
  const stop = async () => {
    if (stopping) process.exit(130);
    await shutdown("stopping");
  };
  // SIGBREAK is Ctrl+Break on Windows; SIGHUP is the terminal window closing.
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"] as const) process.on(signal, () => void stop());
  // The security code a form emails is read and entered for you: from the job inbox with its password, or from
  // mail forwarded to your Jobrx address once forwarding works (some has arrived).
  const inboxUser = env.APPLY_IMAP_USER ?? (await jobInboxAddress(db, userId));
  const forwarding = !(inboxUser && env.JOB_INBOX_PASSWORD) && (await forwardingWorks(db));
  const inbox = inboxUser && env.JOB_INBOX_PASSWORD
    ? codeInbox(imapReader({ host: env.APPLY_IMAP_HOST, port: env.APPLY_IMAP_PORT, user: inboxUser, password: env.JOB_INBOX_PASSWORD }), log)
    : forwarding
      ? codeInbox((since, opts) => readForwarded(db, userId, since, opts), log)
      : null;
  log(`apply runner started for ${name}; watching for approved ${APPLY_ATS.join(", ")} applications (Ctrl+C to stop)`);
  log(`apply runner version ${shortSha(status.version)}${status.message ? ` ("${status.message}")` : ""}${status.localChanges ? ", with uncommitted changes" : ""}`);
  await reportRunnerStatus(db, userId, status).catch((err) => log(`couldn't report the runner's version: ${(err as Error).message}`));
  log(inbox ? `emailed security codes are read from ${forwarding ? "mail forwarded to Jobrx" : inboxUser}` : "emailed security codes: you type them (forwarding to Jobrx isn't set up: Settings > Email tracking)");
  const linkedinOn = env.APPLY_LINKEDIN === "1";
  log(linkedinOn
    ? `LinkedIn Easy Apply is on: searched every 6 hours, at most ${env.APPLY_LINKEDIN_PER_HOUR} an hour and ${env.APPLY_LINKEDIN_PER_DAY} a day`
    : "LinkedIn Easy Apply is off (APPLY_LINKEDIN=1 turns it on)");
  /** Why LinkedIn work is stopped (a security check: until the runner restarts; signed out: until you sign in), or null. */
  let linkedinPaused: string | null = null;
  /** LinkedIn's sign-in page, left open for you to sign in yourself; LinkedIn work goes on once you have. */
  let signInTab: Page | null = null;
  // LinkedIn is searched every 6 hours by whichever of your runners is free first (the time is shared, in the database).
  const lastShared = linkedinOn ? await lastLinkedInSearch(db, userId).catch(() => null) : null;
  if (lastShared?.lastSearch) log(`linkedin: last searched ${new Date(lastShared.lastSearch).toLocaleString()}${lastShared.by && lastShared.by !== runnerId ? " (by another runner)" : ""}; the next search, in about ${Math.max(0, Math.round((Date.parse(lastShared.lastSearch) + LINKEDIN_SEARCH_MS - Date.now()) / 60_000))} minutes, is done by whichever runner is free`);
  /** A LinkedIn search running in its own tab: not one of the open applications, and nothing waits for it. */
  let searching: Promise<void> | null = null;
  /** Stops all LinkedIn work and tells you why: a check is yours to deal with, never the runner's. */
  const pauseLinkedIn = async (why: string, signIn = false) => {
    if (linkedinPaused) return;
    linkedinPaused = why;
    log(`linkedin: paused until ${signIn ? "you sign in" : "the runner restarts"}: ${why}`);
    const next = signIn
      ? "Sign in with your LinkedIn email and password in the runner's Chrome window (Google sign-in doesn't work there); LinkedIn work goes on once you have."
      : "Sort it out in the runner's Chrome window, then restart the runner.";
    tell({ type: "notice", title: "LinkedIn paused", body: why });
    await notify(db, userId, { kind: "runner_stuck", title: "LinkedIn paused", body: `${why} ${next}`, href: "/app/applications" }).catch(() => undefined);
  };
  /** Whether you've signed in on the sign-in tab: LinkedIn work goes on (searching right away). */
  const checkSignIn = async () => {
    if (!signInTab) return;
    const tab = signInTab;
    const state = await signInTabState(tab, () => linkedinBlocked(tab));
    if (state === "closed") {
      // Closed without signing in: asked again in a while, with a new search.
      signInTab = null;
      linkedinPaused = null;
      await setLinkedInSearch(db, userId, searchAgainSoon(Date.now()), runnerId).catch(() => undefined);
      return log("linkedin: the sign-in tab was closed; searching again in 10 minutes (by whichever runner is free)");
    }
    // Still on the sign-in page, or a check while signing in (a code LinkedIn sent you): not yet.
    if (state === "waiting") return;
    log("linkedin: signed in; LinkedIn work goes on");
    await signInTab.close().catch(() => undefined);
    signInTab = null;
    linkedinPaused = null;
    // Searched right away (by this runner, most likely: it's free now).
    await setLinkedInSearch(db, userId, null).catch(() => undefined);
  };
  /** When LinkedIn forms were opened this run: going through one for its questions counts too. */
  const linkedinOpens: number[] = [];
  /** LinkedIn applications submitted since a moment (for the hourly and daily caps). */
  const linkedinSentSince = async (since: Date): Promise<number> => {
    const { count } = await db.from("applications").select("id, jobs!inner(source)", { count: "exact", head: true })
      .eq("user_id", userId).eq("jobs.source", "linkedin").gte("submitted_at", since.toISOString());
    return count ?? 0;
  };

  // One form is filled at a time: a turn ends once the form is filled and waiting for you.
  let turns: Promise<void> = Promise.resolve();
  const fillTurn = (): Promise<() => void> => {
    let end!: () => void;
    const ended = new Promise<void>((r) => (end = r));
    const start = turns.then(() => end);
    turns = turns.then(() => ended);
    return start;
  };
  /** Applications open in a tab (filling, or filled and waiting for you), by id. */
  const open = new Set<string>();
  /** Each open application's site. */
  const openSources = new Map<string, string>();
  /** Whether another LinkedIn application may start now: on, not paused, none open, and under the caps. */
  const linkedinState = (): LinkedInState => ({ on: linkedinOn, pausedWhy: linkedinPaused, appPaused: control.linkedin_paused, searching: !!searching, openSources: openSources.values() });
  const linkedinMayStart = (): Promise<boolean> =>
    linkedinAllowed(linkedinState(), { perHour: env.APPLY_LINKEDIN_PER_HOUR, perDay: env.APPLY_LINKEDIN_PER_DAY }, linkedinOpens, linkedinSentSince, Date.now());
  /** Searches LinkedIn for new Easy Apply jobs matching your roles and filters, and saves them. */
  const searchForJobs = async (previous: number) => {
    const maxAgeHours = searchWindowHours(previous || null, Date.now());
    const [criteria, filter] = await Promise.all([getMatchCriteria(db, userId), getJobFilter(db, userId)]);
    if (criteria.roles.length === 0) return log("linkedin: no target roles in your criteria to search for");
    const { data: known } = await db.from("jobs").select("external_id").eq("source", "linkedin");
    const seen = new Set((known ?? []).map((r) => r.external_id).filter((id): id is string => !!id));
    const remoteOnly = filter.work_types.length === 1 && filter.work_types[0] === "remote";
    const only = filter.locations.length === 1 ? filter.locations[0] : null;
    const location = only && /^(us|usa|united states)$/i.test(only) ? "United States" : only;
    const tab = await (await chrome()).newPage();
    try {
      const found: LinkedInJob[] = [];
      for (const keywords of criteria.roles.slice(0, 3)) {
        const skip = new Set([...seen, ...found.map((j) => j.id)]);
        const res = await searchLinkedIn(tab, { keywords, remoteOnly, location, maxAgeHours }, skip, LINKEDIN_PER_ROLE, log);
        found.push(...res.jobs);
        if (res.blocked === "signed_out") {
          // Left open on the sign-in page for you; nothing is typed for you.
          await tab.goto("https://www.linkedin.com/login", { waitUntil: "domcontentloaded" }).catch(() => undefined);
          await tab.bringToFront().catch(() => undefined);
          signInTab = tab;
          await pauseLinkedIn("The runner's Chrome isn't signed in to LinkedIn.", true);
          break;
        }
        if (res.blocked) {
          await pauseLinkedIn("LinkedIn showed a security check while searching.");
          break;
        }
      }
      if (found.length) {
        const saved = await askApp<{ inserted: number; duplicates: number }>("/api/runner/linkedin-jobs", { jobs: found });
        log(`linkedin: saved ${saved.inserted} new job(s) (${saved.duplicates} already known); matching scores them on its next run`);
      } else log("linkedin: no new Easy Apply jobs");
    } finally {
      if (tab !== signInTab) await tab.close().catch(() => undefined);
    }
  };
  /** Those filled and waiting for you, with their tabs. */
  const waiting = new Map<string, Page>();
  // Live view: while you watch the Applying page (from your phone, say), a screenshot of each open form every
  // few seconds. Nobody watching, nothing is taken.
  const liveTabs = new Map<string, Page>();
  let liveBusy = false;
  let liveFailed = false;
  const liveTimer = setInterval(() => {
    if (liveBusy || liveTabs.size === 0) return;
    liveBusy = true;
    void (async () => {
      if (!(await liveViewWanted(db, userId, new Date()).catch(() => false))) return;
      for (const [id, tab] of liveTabs) {
        if (tab.isClosed()) continue;
        const jpeg = await tab.screenshot({ type: "jpeg", quality: 50, timeout: 4000 }).catch(() => null);
        if (!jpeg) continue;
        await uploadLiveShot(db, userId, id, jpeg).then(
          () => (liveFailed = false),
          (err) => {
            if (!liveFailed) log(`live view: couldn't upload a screenshot: ${(err as Error).message}`);
            liveFailed = true;
          },
        );
      }
    })().finally(() => (liveBusy = false));
  }, LIVE_SHOT_MS);
  // Control from the app (Applying, on your phone, say): pause, LinkedIn only, restart, and a waiting form's
  // Submit it or Hand back. Read every few seconds; each request is done once.
  let control: RunnerControl = runnerControlSchema.parse({});
  /** The time of the last action taken per form, and actions read but not yet taken by their run. */
  const formActionsDone = new Map<string, string>();
  const formActions = new Map<string, FormAction>();
  /** Your answers for empty boxes, as for actions: the time of the last taken per form, and ones not yet typed in. */
  const fillsDone = new Map<string, string>();
  const fills = new Map<string, Record<string, string[]>>();
  /** What's empty on each waiting form, for the app to ask (the runner is the only one that writes it). */
  const leftByForm = new Map<string, { fields: LeftField[]; at: string }>();
  const saveLeft = () => reportLeftFields(db, userId, Object.fromEntries(leftByForm), runnerId).catch((err) => log(`couldn't tell the app what's left on the forms: ${(err as Error).message}`));
  let controlBusy = false;
  const controlTimer = setInterval(() => {
    if (controlBusy || stopping) return;
    controlBusy = true;
    void (async () => {
      const next = await getRunnerControl(db, userId).catch(() => null);
      if (!next) return;
      const was = control;
      control = next;
      const change = afterControlChange(was, next, { startedAt, update, autoUpdate: !!status.autoUpdate, runnerId });
      change.logs.forEach(log);
      if (change.restart) update = "restart";
      for (const [id, action] of newFormActions(next, waiting.keys(), formActionsDone)) {
        formActionsDone.set(id, next.forms[id].at);
        formActions.set(id, action);
      }
      for (const [id, values] of newFills(next, waiting.keys(), fillsDone)) {
        fillsDone.set(id, next.fills[id].at);
        fills.set(id, values);
      }
      // The app shows the runner went along with it.
      if (change.reportNow) {
        lastReport = 0;
        await heartbeat();
        tellState();
      }
    })().finally(() => (controlBusy = false));
  }, CONTROL_POLL_MS);
  // LinkedIn outreach: filling in a request or message you asked for from the app, and Send; looking up who to
  // reach after you apply and who accepted, in the main loop.
  if (linkedinOn) {
    outreach = createOutreach({
      db,
      userId,
      chrome,
      log,
      notice: (title, body) => tell({ type: "notice", title, body }),
      askApp,
      pauseLinkedIn,
      linkedinFree: () =>
        !stopping && !update && !linkedinPaused && !signInTab && !control.linkedin_paused && !runnerHeld(control, runnerId) && !searching
        && ![...openSources.values()].includes("linkedin"),
    });
  }
  let outreachBusy = false;
  const outreachTimer = setInterval(() => {
    if (!outreach || outreachBusy || stopping) return;
    outreachBusy = true;
    void outreach.tick().catch((err) => log(`outreach: ${(err as Error).message}`)).finally(() => (outreachBusy = false));
  }, OUTREACH_POLL_MS);
  /** What you asked of a form from the app, once. */
  const requested = (applicationId: string): FormAction | null => {
    const action = formActions.get(applicationId) ?? null;
    formActions.delete(applicationId);
    return action;
  };
  /** Your answers for a form's empty boxes from the app, once. */
  const fillsRequested = (applicationId: string): Record<string, string[]> | null => {
    const values = fills.get(applicationId) ?? null;
    fills.delete(applicationId);
    return values;
  };
  const reportLeft = async (applicationId: string, fields: LeftField[]) => {
    if (fields.length) leftByForm.set(applicationId, { fields, at: new Date().toISOString() });
    else if (!leftByForm.delete(applicationId)) return;
    await saveLeft();
  };
  // The desktop app: what's open (for its menu), and its menu's Pause, a waiting form brought to the front, and Quit.
  const forms = new Map<string, WaitingForm>();
  const tellState = () =>
    tell({
      type: "state",
      name,
      filling: open.size - waiting.size,
      waiting: [...waiting.keys()].flatMap((id) => forms.get(id) ?? []),
      paused: runnerHeld(control, runnerId),
      linkedinPaused: control.linkedin_paused || !!linkedinPaused,
      updating: !!update,
    });
  port?.on("message", ({ data }) => {
    if (data.type === "stop") void stop();
    else if (data.type === "focus") void waiting.get(data.id)?.bringToFront().catch(() => undefined);
    else if (data.type === "pause") {
      // Resume from its menu also turns this computer's runner back on, if it was turned off from the app.
      const resume = data.paused || !control.off.includes(runnerId) ? Promise.resolve() : setRunnerOff(db, userId, runnerId, false).then(() => undefined);
      void resume.then(() => setRunnerPaused(db, userId, data.paused)).then((next) => {
        control = next;
        log(next.paused ? "paused: no new applications start (what's open stays open)" : "resumed");
        tellState();
      }, (err) => log(`couldn't pause: ${(err as Error).message}`));
    }
  });
  /** The tab of a waiting form you're looking at, if any. */
  const frontTab = async (): Promise<Page | null> => {
    for (const p of waiting.values()) {
      if (p.isClosed()) continue;
      if (await p.evaluate(() => document.visibilityState === "visible").catch(() => false)) return p;
    }
    return null;
  };

  /** Fills one application in a new tab and waits there for it to be submitted (or handed back). */
  const runOne = async (app: Awaited<ReturnType<typeof listReadyToApply>>[number], endTurn: () => void) => {
    let page: Page | null = null;
    try {
      // A new tab comes to the front; the form you're on is put back in front, so it isn't taken away.
      const looking = await frontTab();
      page = await newTab();
      if (looking) await looking.bringToFront().catch(() => undefined);
      const tab = page;
      liveTabs.set(app.id, tab);
      // One driver per job site; Greenhouse forms also get the fields outside their question list.
      const greenhouse = app.job.source === "greenhouse";
      const driver = app.job.source === "ashby" ? ashbyDriver(tab)
        : app.job.source === "lever" ? leverDriver(tab)
        : app.job.source === "linkedin" ? linkedinDriver(tab)
        : app.job.source === "paraform" ? paraformDriver(tab)
        : greenhouseDriver(tab);
      const record = await recordRun(path.join(DATA, "apply-debug"), app.id, tab, driver);
      const both = (line: string) => {
        log(line);
        record.log(line);
      };
      // While another form waits for you, this one doesn't jump in front of it.
      const others = () => [...waiting.keys()].some((id) => id !== app.id);
      const recorded = { ...record.driver, focus: async () => (others() ? undefined : record.driver.focus()) };
      // Its turn to fill is over: the next application can be filled. Only a form left waiting for you is
      // listed and notified ("Ready for you to submit", or that it needs you); one that closed or was handed back isn't.
      const filled = (isWaiting: boolean, unfinished = false) => {
        if (isWaiting) {
          waiting.set(app.id, tab);
          const form = { id: app.id, title: app.job.title, company: app.job.company_name, unfinished };
          forms.set(app.id, form);
          tell({ type: "waiting", form });
          tellState();
        }
        endTurn();
      };
      let outcome = "error";
      let closeTab = false;
      try {
        const result = await applyOne({ db, userId, driver: recorded, extraSteps: greenhouse ? greenhouseExtras(home, school, role) : [], readEmailCode: inbox?.waitForCode, mapFields, alternatives, askInApp, postingClosed, saveApplyLimit, refreshResume, saveResume, fullName: name, email, log: both, filled, fillTurn, requested, fillsRequested, reportLeft }, app);
        outcome =
          result.result === "submitted" ? (result.unconfirmed ? "submitted (the site didn't confirm it)" : "submitted")
          : result.result === "needs_answers" ? `questions for you: ${result.questions}`
          : result.result === "closed" ? "posting closed: expired"
          : `handed back: ${result.reason}`;
        // Submitted tabs are finished with (after a moment to see the thank-you page); handed-back
        // ones stay open for you, except a form nobody submitted in time, reopened from the app.
        // A closed posting has nothing left to do.
        if (result.result === "submitted") setTimeout(() => void tab.close().catch(() => undefined), SUBMITTED_TAB_MS);
        else if (result.result === "needs_answers" || result.result === "closed" || result.closeTab) closeTab = true;
        // A security check on LinkedIn stops all LinkedIn work until you've dealt with it.
        if (app.job.source === "linkedin" && result.result === "handed_back" && (await linkedinBlocked(tab).catch(() => null))) {
          await pauseLinkedIn("LinkedIn showed a security check while applying.");
        }
      } catch (err) {
        both(`${app.id}: failed: ${(err as Error).message}`);
      }
      waiting.delete(app.id);
      const dir = await record.finish(outcome);
      log(`${app.id}: run record in ${path.relative(process.cwd(), dir)}`);
      // Also to the app, so the application's page shows it (and anyone helping you can see it).
      await uploadRun(dir, app, record.startedAt, outcome);
      // Closed after the record is finished, so its last screenshot and the form's HTML are kept.
      if (closeTab) await tab.close().catch(() => undefined);
    } catch (err) {
      log(`${app.id}: failed: ${(err as Error).message}`);
    } finally {
      waiting.delete(app.id);
      if (leftByForm.delete(app.id)) await saveLeft();
      if (liveTabs.delete(app.id)) await removeLiveShot(db, userId, app.id);
      open.delete(app.id);
      openSources.delete(app.id);
      forms.delete(app.id);
      tellState();
      endTurn();
    }
  };

  while (!stopping) {
    try {
      // LinkedIn applications wait while LinkedIn is off, paused, one is open, or a cap is reached.
      const linkedinOk = await linkedinMayStart();
      // Only ids and sites every poll; the one started is read in full (its questions are big).
      const ready = (await listReadyBriefs(db, userId, APPLY_ATS)).filter((a) => !open.has(a.id) && (a.job.source !== "linkedin" || linkedinOk));
      let linkedinStarted = false;
      for (const brief of ready) {
        if (!mayStartAnother({ stopping, update, paused: runnerHeld(control, runnerId), open: open.size, maxOpen: MAX_OPEN })) break;
        if (brief.job.source === "linkedin" && linkedinStarted) continue;
        // Waits for the form being filled to be filled; the ones waiting for you don't hold this up.
        const endTurn = await fillTurn();
        if (stopping) {
          endTurn();
          break;
        }
        // Taken for this runner first: another runner may be after it too, and only one gets it.
        if (!(await claimApplication(db, brief.id).catch(() => false))) {
          endTurn();
          continue;
        }
        // Then read in full; gone meanwhile (skipped from the app): let go of it, on to the next.
        const app = (await listReadyToApply(db, userId, APPLY_ATS, [brief.id]).catch(() => []))[0];
        if (!app) {
          await setApplyStep(db, brief.id, null, null).catch(() => undefined);
          endTurn();
          continue;
        }
        open.add(app.id);
        // Said right away, so a runner starting now doesn't hand it back.
        void reportRunnerStatus(db, userId, { ...status, seenAt: new Date().toISOString(), open: [...open] }).catch(() => undefined);
        openSources.set(app.id, app.job.source);
        if (app.job.source === "linkedin") {
          linkedinStarted = true;
          linkedinOpens.push(Date.now());
        }
        void runOne(app, endTurn);
      }
      await checkSignIn();
      // Every 6 hours, when nothing on LinkedIn is open: new Easy Apply jobs for matching to score. It runs
      // alongside the applications (other sites go on filling); its tab isn't one of the MAX_OPEN open ones.
      // Taken only when this runner is free for it, and only if no other runner took it first.
      if (maySearchLinkedIn({ ...linkedinState(), paused: runnerHeld(control, runnerId) })) {
        const turn = await lastLinkedInSearch(db, userId).catch(() => null);
        if (turn && searchDue(turn, new Date()) && (await claimLinkedInSearch(db, userId, runnerId, turn, new Date()).catch(() => false))) {
          const previous = turn.lastSearch ? Date.parse(turn.lastSearch) : 0;
          searching = searchForJobs(previous)
            .catch((err) => log(`linkedin: search failed: ${(err as Error).message}`))
            .then(async () => {
              // Couldn't search here (signed out, a security check): the time goes back, so another runner can.
              if (linkedinPaused) await setLinkedInSearch(db, userId, turn.lastSearch, turn.by ?? null).catch(() => undefined);
            })
            .finally(() => (searching = null));
        }
      }
      outreach?.background();
      if (ready.length === 0 && open.size === 0 && !searching && !outreach?.busy()) await closeIfIdle();
      await heartbeat();
      tellState();
      await checkUpdate();
      await updateIfIdle();
    } catch (err) {
      log(`poll failed: ${(err as Error).message}`);
    }
    for (let waited = 0; waited < POLL_MS && !stopping; waited += 500) await new Promise((r) => setTimeout(r, 500));
  }
  await searching;
  clearInterval(liveTimer);
  clearInterval(controlTimer);
  clearInterval(outreachTimer);
  await outreach?.stop().catch(() => undefined);
  await rm(files, { recursive: true, force: true });
  // Set inside chrome(), which TypeScript can't follow from here.
  await (browser as BrowserContext | null)?.close().catch(() => undefined);
  log("apply runner stopped");
}

main().catch((err) => {
  console.error(String(err?.message ?? err));
  process.exit(1);
});
