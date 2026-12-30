// The apply runner's flow for one approved application: fill the form, record
// evidence, let the user submit (or submit on a trusted platform), record the
// confirmation and mark it submitted. Anything it can't do is handed back as
// Apply yourself with the reason; it never works around CAPTCHAs or bot checks.
import { SubmitBlocked } from "@/server/integrations/browser/submit";
import type { Db, Json } from "@/server/db/types";
import { ValidationError } from "@/server/core/errors";
import { getApplication, transition } from "@/server/modules/applications/applications.repository";
import {
  addEvidence,
  downloadResume,
  listUnfinished,
  getPlatform,
  listPlatforms,
  setApplyStep,
  updatePlatform,
  type ApplyJob,
  type Platform,
} from "./apply.repository";
import { asPickerDate, buildFillPlan, changedFields, sameText, type FillStep } from "./fill-plan";
import { listFieldMappings, recordFieldOutcome, type FieldAnswer, type FieldMapping } from "./field-mapping";
import { usesLinkedInResume } from "./linkedin-resume";
import { paraformRoleUrl } from "@/server/integrations/ats/paraform";
import { listForRole } from "@/server/modules/discovery/paraform-lists";
import { getApplicationResume } from "@/server/modules/resumes/resumes.repository";
import { applicationHref, notify } from "@/server/modules/notifications/in-app";
import { LIMIT_CAUSE, LIMIT_MESSAGE, recordLimitReached } from "@/server/modules/companies/apply-limits";

/** ATSs the runner can fill (by field name). */
export const APPLY_ATS = ["greenhouse", "ashby", "lever", "linkedin", "paraform"] as const;
/** The most questions asked of Claude at once (the app's map-fields limit). */
const MAP_BATCH = 40;
/** The most pages a form in pages (LinkedIn Easy Apply) is followed through. */
const MAX_PAGES = 12;

/** A required field left empty after the prepared answers: what it asks and how it's answered. */
export type OpenField = {
  key: string;
  label: string;
  /** "agreement" is a lone checkbox (always yours); "combobox" a type-and-pick box. */
  kind: "text" | "textarea" | "select" | "multiselect" | "combobox" | "agreement";
  options: string[];
};

/** A question on the page of a form in pages showing now: what it shows (empty when nothing), and whether it's required. */
export type PageQuestion = OpenField & { value: string[]; required: boolean };

/**
 * A question from a form in pages, asked in the app: one the runner had no answer for (it went past it with a
 * stand-in and discarded the form), one the site had filled in differently from your profile (`conflict`), or
 * one Claude answered from your profile while going through (`answer`, for you to check).
 */
export type QuestionToAsk = {
  key: string;
  label: string;
  kind: OpenField["kind"];
  options: string[];
  required: boolean;
  answer?: string[];
  conflict?: { form: string; yours: string };
};

/** What the runner needs from a browser tab with an application form open. */
export interface FormDriver {
  /**
   * Opens the form: "closed" when the posting says it's no longer accepting applications, "no_form" when the
   * page has no form for another reason (a login wall, already applied).
   */
  open(url: string): Promise<"ok" | "no_form" | "closed">;
  /** Fills one field; false when the field or the option isn't on the page. */
  fill(step: FillStep, resumePath: string): Promise<boolean>;
  /** Each step's current value as shown on the page, by field name (unreadable fields left out). */
  values(steps: FillStep[]): Promise<Record<string, string>>;
  /** Whether the form has this field at all (for the run log: "not on this form" vs couldn't fill). */
  has?(fieldName: string): Promise<boolean>;
  /** Whether this field is a date picker: its answer is typed as a date (MM/DD/YYYY). */
  isDate?(fieldName: string): Promise<boolean>;
  /**
   * The visible required fields still empty, other than `known` (the fields the runner filled):
   * sections it didn't prepare for. Each key is what `fill` takes as a field name.
   */
  openFields?(known: string[]): Promise<OpenField[]>;
  /**
   * A form in pages: uploads the resume where a page asks for it and goes on to the next page. "review" once
   * the last page (with the submit button) shows; "stuck" when it won't move on (a field still needs an answer).
   */
  nextPage?(resumePath: string): Promise<"next" | "review" | "stuck">;
  /** A form in pages: every question on the page showing now, filled in or not. */
  pageQuestions?(): Promise<PageQuestion[]>;
  /** Closes the form without sending it, keeping nothing; false when it wouldn't close. */
  discard?(): Promise<boolean>;
  /** A CAPTCHA or bot check is showing and needs a person. */
  challenge(): Promise<boolean>;
  /** The form asks for a code it emailed to the applicant before it accepts the submit. */
  emailCode(): Promise<boolean>;
  /** Types the emailed code and submits again; false when there's nowhere to type it. */
  enterEmailCode(code: string): Promise<boolean>;
  /** The page says the application was received; its text, or null. */
  confirmation(): Promise<string | null>;
  /**
   * The site refused the submission (Ashby's "flagged as possible spam"): what it said, or null.
   * The runner never tries to get past this; it hands the application back.
   */
  refused?(): Promise<string | null>;
  /** Clicks the form's submit button. */
  submit(): Promise<void>;
  screenshot(): Promise<Uint8Array>;
  /** Brings the window to the front. */
  focus(): Promise<void>;
  /** The user closed the tab. */
  closed(): boolean;
}

/** Everything one application run needs. */
export type ApplyDeps = {
  db: Db;
  userId: string;
  driver: FormDriver;
  /** Fields the form adds outside the job's question list (Country, Location), filled first unless the plan has them. */
  extraSteps?: FillStep[];
  /** Writes the resume to a local file and returns its path. */
  saveResume: (pdf: Uint8Array, fileName: string) => Promise<string>;
  /** Your name, for the resume's file name. */
  fullName: string;
  /** The email in your profile (where replies are read), picked where a form offers a choice of emails. */
  email?: string | null;
  log:(line: string) => void;
  /**
   * Reads the code a form emailed you, from your inbox: mail after `since`, for `company`.
   * Null when none arrives in time; without it you type the code yourself.
   */
  readEmailCode?: (since: Date, company: string) => Promise<string | null>;
  /**
   * Answers required fields the form still has empty, from your profile (Claude, on the server).
   * Without it they're left to you.
   */
  mapFields?: (input: { company: string; title: string; jobId?: string; fields: OpenField[] }) => Promise<FieldAnswer[]>;
  /**
   * Other values to try when a field won't take the prepared one ("Atlanta, GA" in a box that only
   * finds countries): Claude, on the server. Without it the field is left to you.
   */
  alternatives?: (input: { company: string; title: string; jobId?: string; label: string; kind: string; value: string }) => Promise<string[]>;
  /**
   * Makes the application's resume again when it's missing or out of date with your profile (Claude, on the
   * server), just before it's attached: Approve doesn't wait for it. Without it, or when it fails (the Claude
   * budget), the one it has is sent.
   */
  refreshResume?: (applicationId: string) => Promise<void>;
  /** How long to wait for the user to submit (default 30 minutes). */
  waitMs?: number;
  /** How often to look at the page while waiting (default 2 seconds). */
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /** How long to wait before submitting again after the site refused a submission (default 2 minutes). */
  resubmitWaitMs?: number;
  /**
   * Called once the form is filled and waiting for you (`waiting` true), or the run ended before that (false:
   * closed, handed back, failed), so the runner can fill the next application in another tab meanwhile. Only a
   * waiting form is one to tell you about; `unfinished` when something on it is still yours to do, so it isn't
   * ready to submit. Called at most once.
   */
  filled?: (waiting: boolean, unfinished?: boolean) => void;
  /**
   * Waits for a turn to fill the form again (after the site refused it) while another tab may be
   * filling, and returns the call that ends the turn. Without it, it fills right away.
   */
  fillTurn?: () => Promise<() => void>;
  /**
   * Saves a form's questions to the application, to answer in the app (Needs you, or Double-check when
   * they're all answered), and returns the status it's in now. Without it a form with questions it couldn't
   * answer is handed back.
   */
  askInApp?: (applicationId: string, questions: QuestionToAsk[]) => Promise<string>;
  /**
   * Tells the app an application's posting is closed (the runner can't mark a job itself). The app closes the
   * shared job only when its own check of the posting agrees.
   */
  postingClosed?: (applicationId: string) => Promise<void>;
  /**
   * Saves the limit a company's refusal states on the company (shared, so only the server writes it). Without
   * it you're still paused there; the rule just isn't learned.
   */
  saveApplyLimit?: (applicationId: string, said: string) => Promise<void>;
  /**
   * What you asked of this form from the app since it last asked (submit it, or hand it back), once; null when
   * nothing. Without it, nothing is asked.
   */
  requested?: (applicationId: string) => "submit" | "hand_back" | null;
  /**
   * Your answers from the app for boxes still empty on a waiting form (by field key), newly asked since it last
   * asked, once; null when none.
   */
  fillsRequested?: (applicationId: string) => Record<string, string[]> | null;
  /** Tells the app which boxes on a waiting form are still empty, to answer there (none: nothing to show). */
  reportLeft?: (applicationId: string, fields: OpenField[]) => Promise<void>;
};

/** A waiting form's boxes still empty, and how to fill them from the app (with the clock started again). */
type Remote = {
  leftNow: () => Promise<OpenField[]>;
  /** Fills your answers; what took and what didn't, by label. */
  fill: (values: Record<string, string[]>) => Promise<{ filled: string[]; failed: string[] }>;
};

/** How one run ended. */
export type ApplyOutcome =
  /** unconfirmed: the site never showed its confirmation page (see {@link submittedUnconfirmed}). */
  | { result: "submitted"; changed: string[]; unconfirmed?: true }
  /** closeTab: nobody is using the tab any more (the wait timed out); otherwise it stays open to finish by hand. */
  | { result: "handed_back"; reason: string; closeTab?: boolean }
  /** A form in pages had questions for you: discarded unsent, and asked in the app. */
  | { result: "needs_answers"; questions: number }
  /** The posting stopped taking applications: expired, nothing for you to do. */
  | { result: "closed" };

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** The hosted form URL of a posting on a supported ATS. */
export function formUrl(job: ApplyJob["job"]): string | null {
  if (job.source === "greenhouse" && job.board_token) {
    // The embed page serves the form itself; the hosted job page redirects companies with
    // their own careers site (Pinterest, say) to it, where the form sits in an iframe.
    return `https://job-boards.greenhouse.io/embed/job_app?for=${encodeURIComponent(job.board_token)}&token=${encodeURIComponent(job.external_id)}`;
  }
  if (job.source === "lever" && job.board_token) {
    return `https://jobs.lever.co/${encodeURIComponent(job.board_token)}/${encodeURIComponent(job.external_id)}/apply`;
  }
  if (job.source === "linkedin") return `https://www.linkedin.com/jobs/view/${encodeURIComponent(job.external_id)}/`;
  if (job.source === "ashby" && job.board_token) {
    return `https://jobs.ashbyhq.com/${encodeURIComponent(job.board_token)}/${encodeURIComponent(job.external_id)}/application`;
  }
  return null;
}

/** A Paraform role's page on the list it came to you on, or null when it isn't on one of your lists. */
async function paraformFormUrl(db: Db, userId: string, roleId: string): Promise<string | null> {
  const listId = await listForRole(db, userId, roleId);
  return listId ? paraformRoleUrl(listId, roleId) : null;
}

/** Hands an application back to the user as Apply yourself, with the reason. */
async function handBack(deps: ApplyDeps, app: ApplyJob, reason: string): Promise<Extract<ApplyOutcome, { result: "handed_back" }>> {
  deps.log(`${app.id}: handed back: ${reason}`);
  await setApplyStep(deps.db, app.id, null, reason);
  await transition(deps.db, app.id, "manual", "worker:handback", { reason });
  await notify(deps.db, deps.userId, {
    kind: "runner_stuck", title: `Runner stuck: ${app.job.title} at ${app.job.company_name}`, body: reason,
    href: applicationHref(app.id), applicationId: app.id,
  });
  return { result: "handed_back", reason };
}

/**
 * The posting stopped taking applications before this one was sent: Expired (as discovery expires one whose
 * posting left its board), with no hand-back, since there's nothing to apply to. The app is told, and closes
 * the shared job if its own check of the posting agrees.
 */
async function postingClosed(deps: ApplyDeps, app: ApplyJob): Promise<Extract<ApplyOutcome, { result: "closed" }>> {
  const note = "The posting is no longer accepting applications.";
  deps.log(`${app.id}: ${note} Expired.`);
  await setApplyStep(deps.db, app.id, null, note);
  await transition(deps.db, app.id, "expired", "system:posting_closed", { reason: note });
  await deps.postingClosed?.(app.id).catch((err) => deps.log(`${app.id}: couldn't mark the job closed: ${(err as Error).message}`));
  return { result: "closed" };
}

/** The runner waits for you in the Chrome window: the application says why, and a notification tells you. */
async function waitForYou(deps: ApplyDeps, app: ApplyJob, note: string): Promise<void> {
  await setApplyStep(deps.db, app.id, "waiting_for_you", note);
  await notify(deps.db, deps.userId, {
    kind: "runner_waiting", title: `Waiting for you in Chrome: ${app.job.title} at ${app.job.company_name}`, body: note,
    href: applicationHref(app.id), applicationId: app.id,
  });
}

/**
 * Reads the emailed code from your inbox and enters it. The mail can land a little
 * before the form shows the code box, so mail from the last few minutes counts.
 *
 * @returns Whether the code was entered (and the form submitted again).
 */
async function enterCodeFromInbox(deps: ApplyDeps, app: ApplyJob): Promise<boolean> {
  if (!deps.readEmailCode) return false;
  await setApplyStep(deps.db, app.id, "submitting", "The form emailed a code; reading it from your inbox.");
  deps.log(`${app.id}: the form asks for an emailed code; checking the inbox`);
  const code = await deps.readEmailCode(new Date(Date.now() - 5 * 60_000), app.job.company_name);
  if (!code) {
    deps.log(`${app.id}: no code arrived in the inbox`);
    return false;
  }
  const entered = await deps.driver.enterEmailCode(code);
  deps.log(`${app.id}: ${entered ? "entered the emailed code and submitted" : "found the code but no box to type it in"}`);
  return entered;
}

/** How long a form with a step only you can do (an assessment) stays open for you; the runner waits meanwhile. */
const YOUR_STEPS_WAIT_MS = 60 * 60_000;
/**
 * A refusal that submitting again won't change: the company's limit on applications ("You have reached the
 * application limit"), or one already sent for this job.
 */
const FINAL_REFUSAL = /application limit|limit(ing)? applications|maximum number of applications|already (applied|submitted)|no longer accepting applications/i;
/** The part of {@link FINAL_REFUSAL} that's a limit on how many you can send there. */
const LIMIT = LIMIT_MESSAGE;

/**
 * Submitted, but the site never showed a confirmation page the runner knows: moved to Submitted all the same (the
 * confirmation email moves it on to Confirmed). Handing it back instead let it be sent to the runner again, which
 * filled the form a second time and said it was ready for you to submit.
 */
export async function submittedUnconfirmed(
  deps: ApplyDeps, app: ApplyJob, platform: Platform, within: string,
): Promise<Extract<ApplyOutcome, { result: "submitted" }>> {
  const note = `Submitted, but the site didn't show a confirmation within ${within}. Look for its confirmation email; if none comes, check on the site whether it went through.`;
  deps.log(`${app.id}: submitted, not confirmed by the site`);
  await setApplyStep(deps.db, app.id, null, note);
  await transition(deps.db, app.id, "submitted", "worker:unconfirmed", { mode: platform.mode, reason: note });
  // Not a clean run: a trusted platform goes back under supervision.
  if (platform.mode === "auto") await updatePlatform(deps.db, deps.userId, app.job.source, { clean_streak: 0, mode: "supervised" });
  await notify(deps.db, deps.userId, {
    kind: "submitted", title: `Submitted (not confirmed): ${app.job.title} at ${app.job.company_name}`, body: note,
    href: applicationHref(app.id), applicationId: app.id,
  });
  return { result: "submitted", changed: [], unconfirmed: true };
}

/** The company won't take this application: it's skipped with what they said (nothing to retry or finish by hand). */
async function notTaken(deps: ApplyDeps, app: ApplyJob, said: string): Promise<Extract<ApplyOutcome, { result: "handed_back" }>> {
  const reason = `${app.job.company_name} won't take this application: "${said}"`.slice(0, 500);
  deps.log(`${app.id}: not taken: ${said}`);
  await setApplyStep(deps.db, app.id, null, reason);
  // One refused for a limit comes back once the limit allows (see reviveAfterLimit).
  await transition(deps.db, app.id, "skipped", LIMIT.test(said) ? LIMIT_CAUSE : "worker:not_taken", { reason });
  // A limit on applications: paused there until a slot frees up, and the others there not sent yet skipped.
  if (LIMIT.test(said) && app.job_id) {
    // The rule goes on the company (shared), which only the server writes.
    await deps.saveApplyLimit?.(app.id, said).catch((err) => deps.log(`${app.id}: couldn't save the company's limit: ${(err as Error).message}`));
    const limit = await recordLimitReached(deps.db, deps.userId, app.job_id, said, new Date()).catch((err) => {
      deps.log(`${app.id}: couldn't record the limit: ${(err as Error).message}`);
      return null;
    });
    if (limit) deps.log(`${app.id}: ${app.job.company_name} paused until ${limit.until.toISOString().slice(0, 10)}; skipped ${limit.skipped} more there`);
  }
  await notify(deps.db, deps.userId, {
    kind: "runner_stuck", title: `Not sent: ${app.job.title} at ${app.job.company_name}`, body: reason,
    href: applicationHref(app.id), applicationId: app.id,
  });
  return { result: "handed_back", reason, closeTab: true };
}

/** How long after submitting from the app it waits for the confirmation before saying it didn't go through. */
const SUBMIT_FROM_APP_MS = 20_000;

/** How long to wait before submitting again after the site refused a submission (it suggests a few minutes). */
const RESUBMIT_WAIT_MS = 2 * 60_000;

/**
 * Waits for the confirmation page, keeping the last field values seen so
 * changes the user made can be found afterwards.
 *
 * @param autoSubmitted - The runner already clicked Submit itself: when the site doesn't confirm it soon, you're
 * told to look at the form (as after submitting from the app), rather than it showing Submitting until it times out.
 */
async function waitForConfirmation(deps: ApplyDeps, steps: FillStep[], app: ApplyJob, platform: Platform, waitMs?: number, remote?: Remote, autoSubmitted = false) {
  const { driver } = deps;
  const sleep = deps.sleep ?? defaultSleep;
  const pollMs = deps.pollMs ?? 2000;
  const wait = deps.waitMs ?? waitMs ?? 30 * 60_000;
  let deadline = Date.now() + wait;
  let last: Record<string, string> = {};
  let askedForCheck = false;
  let askedForCode = false;
  /** When it submitted because you asked from the app, and whether it said that didn't go through. */
  let submittedAt: number | null = autoSubmitted ? Date.now() : null;
  /** Whether a Submit click went through (the runner's own, or from the app), not refused by the page. */
  let clicked = autoSubmitted;
  let byApp = false;
  let saidNotThrough = false;
  while (Date.now() < deadline) {
    if (driver.closed()) return { closed: true as const };
    const text = await driver.confirmation();
    if (text != null) return { text, last };
    const refused = await driver.refused?.().catch(() => null);
    if (refused) return { refused, last };
    const values = remote ? (deps.fillsRequested?.(app.id) ?? null) : null;
    if (remote && values && Object.keys(values).length) {
      // Your answers from the app: typed into the form, and the clock starts again (you're on it).
      deadline = Date.now() + wait;
      const done = await remote.fill(values).catch((err) => {
        deps.log(`${app.id}: couldn't fill from the app: ${(err as Error).message}`);
        return { filled: [] as string[], failed: Object.keys(values) };
      });
      const left = await remote.leftNow().catch(() => [] as OpenField[]);
      await deps.reportLeft?.(app.id, left).catch(() => undefined);
      const list = (labels: string[]) => labels.map((l) => `"${l}"`).join(", ");
      const said = [
        done.filled.length ? `Filled ${list(done.filled)} from the app.` : "",
        done.failed.length ? `${list(done.failed)} didn't take what you gave.` : "",
        left.length ? `Still empty: ${list(left.map((f) => f.label))}.` : "Nothing required is empty now: check it and Submit it.",
      ].filter(Boolean).join(" ");
      deps.log(`${app.id}: ${said}`);
      await setApplyStep(deps.db, app.id, "waiting_for_you", said);
    }
    const asked = deps.requested?.(app.id) ?? null;
    if (asked === "hand_back") return { handBack: true as const };
    if (asked === "submit") {
      // Your values as they are now, for what you changed; then Submit, as you would.
      try {
        last = { ...last, ...(await driver.values(steps)) };
      } catch {
        // Keep the last values seen.
      }
      deps.log(`${app.id}: submitting, as asked from the app`);
      await setApplyStep(deps.db, app.id, "submitting", "Submitting, as you asked from the app.");
      const blocked = await driver.submit().then(
        () => null,
        (err) => {
          deps.log(`${app.id}: submit failed: ${(err as Error).message}`);
          return err instanceof SubmitBlocked ? err.message : "Submit wouldn't take the click";
        },
      );
      submittedAt = Date.now();
      clicked = clicked || !blocked;
      byApp = true;
      saidNotThrough = false;
      if (blocked) {
        // Said now, not after waiting for a confirmation that can't come.
        saidNotThrough = true;
        await waitForYou(deps, app, `Couldn't submit from the app: ${blocked}. Look at it in the Chrome window, or hand it back.`);
      }
    }
    if (submittedAt && !saidNotThrough && Date.now() - submittedAt > SUBMIT_FROM_APP_MS) {
      // Still on the form: something on it needs you (a required field, a check).
      saidNotThrough = true;
      await waitForYou(
        deps, app,
        byApp
          ? "Submitting from the app didn't go through: the form still needs something. Look at it in the Chrome window, or hand it back."
          : "Submitted, but the site hasn't confirmed it: the form may still need something. Look at it in the Chrome window and submit it there, or hand it back.",
      );
      // You asked from the app, so you're there; otherwise the window comes to the front.
      if (!byApp) await driver.focus();
    }
    if ((platform.mode === "auto" || submittedAt) && !askedForCheck && (await driver.challenge())) {
      // A check after an automatic submit is the user's to complete, never the runner's.
      askedForCheck = true;
      await waitForYou(deps, app, "Complete the verification check in the Chrome window.");
      await driver.focus();
    }
    if (!askedForCode && (await driver.emailCode())) {
      askedForCode = true;
      if (!(await enterCodeFromInbox(deps, app))) {
        await waitForYou(deps, app, "The form emailed you a code. Enter it in the Chrome window to finish submitting.");
        await driver.focus();
      }
    }
    try {
      last = { ...last, ...(await driver.values(steps)) };
    } catch {
      // The page is navigating (submit in progress); keep the last values.
    }
    await sleep(pollMs);
  }
  // Submitted when a click went through, or when the form is gone from the tab (you submitted it yourself and the
  // site's thank-you page isn't one the runner knows). A form in pages ends on a review page without the fields
  // from earlier pages, so there only a click counts.
  const paged = !!(driver.nextPage && driver.pageQuestions);
  const readable = steps.filter((s) => s.kind !== "resume" && s.kind !== "check" && s.kind !== "decline");
  const formGone = !paged && readable.length > 0 && !driver.closed()
    && Object.keys(await driver.values(readable).catch(() => ({ unknown: "" }))).length === 0;
  return { timedOut: true as const, submitted: clicked || formGone, tried: submittedAt != null };
}

/** Text answers to the form's date pickers, as the date to type; one that names no date is left as it is (and won't fill). */
async function asDates(driver: FormDriver, steps: FillStep[], now: Date): Promise<Map<string, FillStep>> {
  const out = new Map<string, FillStep>();
  if (!driver.isDate) return out;
  for (const step of steps) {
    if (step.kind !== "text" || !(await driver.isDate(step.fieldName).catch(() => false))) continue;
    const value = asPickerDate(step.value, now);
    if (value && value !== step.value) out.set(step.fieldName, { ...step, value });
  }
  return out;
}

/**
 * Fills and submits one approved application. An unexpected error (the page
 * changed, Chrome crashed) hands it back too, so nothing is left half-done.
 *
 * @returns Submitted (with the fields the user changed), or handed back with the reason.
 */
export async function applyOne(deps: ApplyDeps, app: ApplyJob): Promise<ApplyOutcome> {
  let isFilled = false;
  const filled = (waiting: boolean, unfinished?: boolean) => {
    if (isFilled) return;
    isFilled = true;
    deps.filled?.(waiting, unfinished);
  };
  try {
    return await run({ ...deps, filled }, app);
  } catch (err) {
    // The note keeps the first line; the terminal gets the whole trace to debug from.
    deps.log(`${app.id}: error: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
    return handBack(deps, app, `The apply runner hit an error: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}`);
  } finally {
    // Closed, handed back or failed before it was filled: the next one can be filled (no form waits for you).
    filled(false);
  }
}

/** A field filled outside the prepared answers: the step as filled, and the form's own label. */
type ExtraFill = { step: FillStep; label: string; value: string[] };

/** What learned values are kept under for a job: its board, else the company's name. */
// LinkedIn asks the same questions everywhere ("How many years of TypeScript?"): learned once for all of them.
const mappingCompany = (app: ApplyJob) => (app.job.source === "linkedin" ? "linkedin" : (app.job.board_token ?? app.job.company_name));

/** Kinds whose value is typed or searched for, so another wording of it can be tried. */
const RETRYABLE = new Set<FillStep["kind"]>(["text", "location", "closest"]);

/**
 * Fills one prepared step. A required typed or searched field first gets what worked on this form
 * before (learned); if the prepared value doesn't take, Claude suggests other wordings to try
 * ("Atlanta, GA" → "United States" where the box only finds countries).
 *
 * @returns true when the prepared value took; a fill by another value (learned, or by AI and held
 * for you to check); or false when nothing took.
 */
async function fillStep(
  deps: ApplyDeps,
  app: ApplyJob,
  step: FillStep,
  resumePath: string,
  mappings: Map<string, FieldMapping>,
): Promise<boolean | { by: "ai" | "learned"; fill: ExtraFill }> {
  const typed = step.required && RETRYABLE.has(step.kind) && "value" in step && typeof step.value === "string" ? step.value : null;
  const withValue = (value: string, label = step.label) => ({ ...step, label, value }) as FillStep;
  const learned = typed != null ? mappings.get(step.fieldName) : undefined;
  if (typed != null && learned?.learned && learned.value[0] && learned.value[0] !== typed) {
    const alt = withValue(learned.value[0]);
    if (await deps.driver.fill(alt, resumePath)) return { by: "learned", fill: { step: alt, label: step.label, value: learned.value } };
  }
  if (await deps.driver.fill(step, resumePath)) return true;
  if (typed == null || !deps.alternatives) return false;
  const tries = await deps
    .alternatives({ company: app.job.company_name, title: app.job.title, jobId: app.job_id, label: step.label, kind: step.kind, value: typed })
    .catch((err) => {
      deps.log(`${app.id}: couldn't ask Claude for another value for "${step.label}": ${(err as Error).message}`);
      return [] as string[];
    });
  for (const value of tries) {
    // Marked in the run log, so the checklist shows what Claude filled.
    const alt = withValue(value, `${step.label} (filled by AI)`);
    if (await deps.driver.fill(alt, resumePath)) {
      deps.log(`${app.id}: "${step.label}" didn't take "${typed}"; filled by AI with "${value}"`);
      return { by: "ai", fill: { step: alt, label: step.label, value: [value] } };
    }
  }
  return false;
}

/** A filled value as a step for the driver: text, a choice, or a search to pick from. */
function stepFor(field: OpenField, value: string[], label: string): FillStep {
  const base = { fieldName: field.key, label, required: true };
  if (field.kind === "select" || field.kind === "multiselect") return { kind: "select", ...base, value };
  if (field.kind === "combobox") return { kind: "closest", ...base, value: value[0] };
  return { kind: "text", ...base, value: value[0] };
}

/**
 * Fills the required fields a form still has empty after the prepared answers: from what was learned
 * for this company, else from your profile by Claude. Writing, agreements and anything Claude isn't
 * sure of are left to you.
 *
 * @returns What was filled by AI (held for you to check), from learned mappings, and left to you.
 */
async function fillOpenFields(deps: ApplyDeps, app: ApplyJob, filled: FillStep[], resumePath: string, mappings: Map<string, FieldMapping>) {
  const out = { ai: [] as ExtraFill[], learned: [] as ExtraFill[], left: [] as string[], mappings, company: mappingCompany(app) };
  if (!deps.driver.openFields) return out;
  const open = await deps.driver.openFields(filled.map((s) => s.fieldName)).catch(() => []);
  if (open.length === 0) return out;
  deps.log(`${app.id}: required fields still empty after the prepared answers: ${open.map((f) => `"${f.label}"`).join(", ")}`);

  const ask: OpenField[] = [];
  for (const field of open) {
    const learned = out.mappings.get(field.key);
    if (!learned?.learned || field.kind === "agreement") {
      ask.push(field);
      continue;
    }
    const step = stepFor(field, learned.value, field.label);
    if (await deps.driver.fill(step, resumePath)) out.learned.push({ step, label: field.label, value: learned.value });
    else out.left.push(field.label);
  }

  const answers = ask.length && deps.mapFields
    ? await deps.mapFields({ company: app.job.company_name, title: app.job.title, jobId: app.job_id, fields: ask }).catch((err) => {
        deps.log(`${app.id}: couldn't ask Claude about the open fields: ${(err as Error).message}`);
        return [] as FieldAnswer[];
      })
    : [];
  for (const field of ask) {
    const answer = answers.find((a) => a.key === field.key);
    if (!answer?.value) {
      out.left.push(field.label);
      continue;
    }
    // Marked in the run log, so the checklist shows what Claude filled.
    const step = stepFor(field, answer.value, `${field.label} (filled by AI)`);
    if (await deps.driver.fill(step, resumePath)) {
      out.ai.push({ step, label: field.label, value: answer.value });
      deps.log(`${app.id}: filled "${field.label}" by AI with ${answer.value.join(", ")} (${answer.reason})`);
    } else out.left.push(field.label);
  }
  if (out.left.length) deps.log(`${app.id}: left to you: ${out.left.map((l) => `"${l}"`).join(", ")}`);
  return out;
}

/** What's left to you when a form in pages stopped before its last page. */
const STOPPED = "a page of the form it couldn't get past";

/** Contact details LinkedIn fills in from your account: kept as they are. */
const CONTACT = /\b(e-?mail|phone|mobile|country code|first name|last name|full name)\b/i;
const lower = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();
/** Whether what a field shows is this answer. */
const sameAnswer = (shown: string[], answer: string[]) =>
  shown.length === answer.length && shown.every((v, i) => lower(v) === lower(answer[i]) || sameText(v, answer[i]));
/** A step's answer as a list, for comparing with what the page shows; null for a resume or a decline. */
const stepAnswer = (step: FillStep): string[] | null =>
  step.kind === "select" ? step.value : "value" in step && typeof step.value === "string" ? [step.value] : null;

/**
 * Something to get past a question it has no answer for, so the pages after it can be seen: the first option,
 * or a short placeholder. Only ever on a form that's then discarded, never sent.
 */
export function standIn(q: Pick<PageQuestion, "kind" | "options">): string[] | null {
  if (q.kind === "agreement") return null;
  if (q.kind === "select" || q.kind === "multiselect") return q.options.length ? [q.options[0]] : null;
  if (q.kind === "textarea") return ["N/A"];
  if (q.kind === "combobox") return ["New York"];
  return ["1"];
}

const asked = (q: PageQuestion): QuestionToAsk => ({ key: q.key, label: q.label, kind: q.kind, options: q.options, required: q.required });

/**
 * Goes through a form in pages (LinkedIn Easy Apply) to its review page. On each page every question gets
 * your answer from the app over anything the site filled in, else a learned one, else Claude's from your
 * profile. One the site filled in (from an application before) is kept unless your profile says otherwise,
 * which is asked in the app. A required question with no answer gets a stand-in so the next pages can be
 * seen, and is asked in the app: the form is then discarded, never sent.
 */
async function walkPages(deps: ApplyDeps, app: ApplyJob, steps: FillStep[], resumePath: string, mappings: Map<string, FieldMapping>) {
  const { driver } = deps;
  const out = {
    ai: [] as ExtraFill[], learned: [] as ExtraFill[], left: [] as string[], mappings, company: mappingCompany(app),
    missed: [] as string[], ask: [] as QuestionToAsk[], answered: [] as QuestionToAsk[], reached: false,
  };
  const plan = new Map(steps.filter((x) => x.kind !== "resume").map((x) => [x.fieldName, x]));
  for (let page = 0; page < MAX_PAGES; page++) {
    const shown = await driver.pageQuestions!();
    const toAsk: PageQuestion[] = [];
    for (const q of shown) {
      const mine = plan.get(q.key);
      if (mine) {
        // Your answer from the app goes in, over anything the site had filled in.
        const answer = stepAnswer(mine);
        if (answer && sameAnswer(q.value, answer)) continue;
        if (!(await driver.fill(mine, resumePath)) && q.required) out.missed.push(mine.label);
        continue;
      }
      // An email picker (LinkedIn's lists your account's addresses, your primary one picked): the email in your
      // profile, where replies to applications are read. One that doesn't offer it keeps the site's.
      if (deps.email && q.kind === "select" && /\be-?mail\b/i.test(q.label)) {
        const yours = q.options.find((o) => lower(o) === lower(deps.email!));
        if (yours) {
          if (!sameAnswer(q.value, [yours]) && !(await driver.fill(stepFor(q, [yours], q.label), resumePath))) out.missed.push(q.label);
          continue;
        }
        deps.log(`${app.id}: "${q.label}" doesn't offer ${deps.email}; add it to your LinkedIn account to apply with it`);
      }
      const learned = mappings.get(q.key);
      if (learned?.learned && learned.value.length && q.kind !== "agreement") {
        if (sameAnswer(q.value, learned.value)) continue;
        const step = stepFor(q, learned.value, q.label);
        if (await driver.fill(step, resumePath)) out.learned.push({ step, label: q.label, value: learned.value });
        else if (q.required) out.left.push(q.label);
        continue;
      }
      if (q.kind === "agreement") {
        if (q.required && q.value.length === 0) out.left.push(q.label);
        continue;
      }
      if (q.value.length === 0 ? q.required : !CONTACT.test(q.label)) toAsk.push(q);
    }
    // Asked in batches the app takes (a long page of questions is several asks).
    const answers: FieldAnswer[] = [];
    for (let at = 0; deps.mapFields && at < toAsk.length; at += MAP_BATCH) {
      const fields = toAsk.slice(at, at + MAP_BATCH).map(({ key, label, kind, options }) => ({ key, label, kind, options }));
      answers.push(...(await deps.mapFields({ company: app.job.company_name, title: app.job.title, jobId: app.job_id, fields }).catch((err) => {
        deps.log(`${app.id}: couldn't ask Claude about the form's questions: ${(err as Error).message}`);
        return [] as FieldAnswer[];
      })));
    }
    for (const q of toAsk) {
      const found = answers.find((a) => a.key === q.key);
      const answer = found?.value ?? [];
      if (q.value.length && found?.saved) {
        // Your own saved answer (your middle name) goes in over what the site had filled in.
        if (sameAnswer(q.value, answer)) continue;
        const took = await driver.fill(stepFor(q, answer, q.label), resumePath);
        deps.log(`${app.id}: "${q.label}" showed "${q.value.join(", ")}"; ${took ? "filled with" : "it wouldn't take"} your saved answer`);
        if (!took) out.missed.push(q.label);
        continue;
      }
      if (q.value.length) {
        // Filled in by the site from an application before: kept, unless your profile says otherwise.
        if (answer.length && !sameAnswer(q.value, answer)) {
          out.ask.push({ ...asked(q), conflict: { form: q.value.join(", "), yours: answer.join(", ") } });
          deps.log(`${app.id}: "${q.label}" shows "${q.value.join(", ")}"; your profile says "${answer.join(", ")}"`);
        }
        continue;
      }
      if (answer.length) {
        // Marked in the run log, so the checklist shows what Claude filled.
        const step = stepFor(q, answer, `${q.label} (filled by AI)`);
        if (await driver.fill(step, resumePath)) {
          out.ai.push({ step, label: q.label, value: answer });
          out.answered.push({ ...asked(q), answer });
          deps.log(`${app.id}: filled "${q.label}" by AI with ${answer.join(", ")}`);
          continue;
        }
      }
      // No answer: asked in the app, with a stand-in meanwhile to see the pages after it.
      out.ask.push(asked(q));
      const stand = standIn(q);
      const took = stand ? await driver.fill(stepFor(q, stand, q.label), resumePath) : false;
      deps.log(`${app.id}: no answer for "${q.label}"; ${took ? "a stand-in to go on, asked in the app" : "asked in the app"}`);
    }
    const moved = await driver.nextPage!(resumePath);
    if (moved === "review") return { ...out, reached: true };
    if (moved === "stuck") return out;
  }
  return out;
}

/**
 * A form in pages with questions for you: discarded unsent, and the questions (with Claude's answers from
 * going through, to check) asked in the app. Handed back when it can't be closed, or there's no app to ask in.
 */
async function askInApp(deps: ApplyDeps, app: ApplyJob, walk: Awaited<ReturnType<typeof walkPages>>): Promise<ApplyOutcome> {
  // A page read twice (it didn't move on) lists its questions twice: each question once, as last seen.
  const once = <T extends { key: string }>(qs: T[]) => [...new Map(qs.map((q) => [q.key, q])).values()];
  const ask = once(walk.ask);
  const answered = once(walk.answered).filter((q) => !ask.some((a) => a.key === q.key));
  const labels = ask.map((q) => `"${q.label}"`).join(", ");
  const closed = await deps.driver.discard!().catch(() => false);
  if (!closed) return handBack(deps, app, `The form has placeholder answers in it for questions it couldn't answer (${labels}). Close it with Discard in the Chrome window; don't submit it.`);
  if (!deps.askInApp) return handBack(deps, app, `The form asks questions it couldn't answer: ${labels}. It was discarded, nothing was sent.`);
  const status = await deps.askInApp(app.id, [...ask, ...answered]);
  const conflicts = ask.filter((q) => q.conflict).length;
  const open = ask.length - conflicts;
  const what = [open ? `${open} ${open === 1 ? "question" : "questions"} to answer` : "", conflicts ? `${conflicts} where LinkedIn had something else filled in` : ""].filter(Boolean).join(" and ");
  await setApplyStep(deps.db, app.id, null, `Went through the form and discarded it unsent: ${what}. Answer in the app, approve it again, and the runner fills it.`);
  await notify(deps.db, deps.userId, {
    kind: "prepared", title: `Questions from the form: ${app.job.title} at ${app.job.company_name}`, body: `${what[0].toUpperCase()}${what.slice(1)}.`,
    href: applicationHref(app.id), applicationId: app.id,
  });
  deps.log(`${app.id}: discarded unsent; ${what}, asked in the app (now ${status})`);
  return { result: "needs_answers", questions: ask.length };
}

async function run(deps: ApplyDeps, app: ApplyJob): Promise<ApplyOutcome> {
  const { db, userId, driver, log } = deps;
  const where = `${app.job.title} at ${app.job.company_name}`;
  // A Paraform role's application is on the list the recruiter sent you, so its address is yours alone.
  const url = app.job.source === "paraform" ? await paraformFormUrl(db, userId, app.job.external_id) : formUrl(app.job);
  if (!url) {
    return handBack(deps, app, app.job.source === "paraform" ? "This role isn't on any recruiter's list you were sent." : `The runner can't fill ${app.job.source} forms yet.`);
  }

  const plan = buildFillPlan(app.questions);
  const known = new Set(plan.steps.map((s) => s.fieldName));
  // Extras go first (Country before the phone it formats) and aren't checked for your edits.
  // The resume goes first: some forms (Lever) read it and pre-fill other fields, which the rest then overwrite.
  const ordered = [...(deps.extraSteps ?? []).filter((s) => !known.has(s.fieldName)), ...plan.steps];
  let steps = [...ordered.filter((s) => s.kind === "resume"), ...ordered.filter((s) => s.kind !== "resume")];
  let planSteps = plan.steps;
  if (plan.blockers.length) return handBack(deps, app, `Can't fill the form: ${plan.blockers.join("; ")}.`);
  if (deps.refreshResume) {
    try {
      await deps.refreshResume(app.id);
      const resume = await getApplicationResume(db, app.id);
      app = { ...app, resume: resume ? { pdf_path: resume.pdf_path, sha256: resume.sha256 } : null };
    } catch (err) {
      log(`${app.id}: couldn't bring the resume up to date, sending the one it has: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  // On LinkedIn with "use the resume on LinkedIn" on, there's none to attach: LinkedIn's own stays picked
  // (one you had made for this job anyway is sent).
  const onFile = !app.resume?.pdf_path && app.job.source === "linkedin" && (await usesLinkedInResume(db, userId));
  if (!onFile && !app.resume?.pdf_path) return handBack(deps, app, "No resume PDF was prepared for this application.");

  const platform = await getPlatform(db, userId, app.job.source);
  // A failure on a trusted platform puts it back under supervision.
  const fail = async (reason: string) => {
    if (platform.mode === "auto") await updatePlatform(db, userId, app.job.source, { clean_streak: 0, mode: "supervised" });
    return handBack(deps, app, reason);
  };

  await setApplyStep(db, app.id, "filling", `Filling the form for ${where}.`);
  log(`${app.id}: filling ${where}`);
  // "" is no file of ours: the form keeps the resume it has.
  const resumePath = !app.resume?.pdf_path ? "" : await deps.saveResume(await downloadResume(db, app.resume.pdf_path), `${deps.fullName} Resume.pdf`);

  const opened = await driver.open(url);
  if (opened === "closed") return postingClosed(deps, app);
  if (opened === "no_form") return handBack(deps, app, "The posting has no application form (it may have closed).");
  // A date picker ("earliest start date") takes a date: "immediately available" is typed as today's date.
  const dated = await asDates(driver, steps, new Date());
  if (dated.size) {
    const swap = (x: FillStep) => dated.get(x.fieldName) ?? x;
    steps = steps.map(swap);
    planSteps = planSteps.map(swap);
    for (const d of dated.values()) if (d.kind === "text") log(`${app.id}: "${d.label}" is a date picker; typed as ${d.value}`);
  }
  const missed: string[] = [];
  // Optional questions it couldn't fill; extras are left out, since most forms lack some of them.
  const skipped: string[] = [];
  const mappings = await listFieldMappings(db, userId, app.job.source, mappingCompany(app)).catch(() => new Map<string, FieldMapping>());
  // Prepared fields filled with another value than prepared (learned, or by AI): checked and learned like extras.
  const recovered = { ai: [] as ExtraFill[], learned: [] as ExtraFill[] };
  // A form in pages is filled page by page as it's gone through (below).
  const paged = !!(driver.nextPage && driver.pageQuestions);
  for (const step of paged ? [] : steps) {
    const filled = await fillStep(deps, app, step, resumePath, mappings);
    if (filled === true) continue;
    if (filled) {
      recovered[filled.by].push(filled.fill);
      continue;
    }
    if (step.required) missed.push(step.label);
    else if (known.has(step.fieldName)) skipped.push(step.label);
  }
  const except = skipped.length ? ` It couldn't fill ${skipped.map((m) => `"${m}"`).join(", ")}.` : "";
  // Steps only you can do (an assessment, a file to attach): everything else is filled, then it waits for you.
  const yours = plan.yours.length ? ` ${plan.yours.map((m) => `"${m}"`).join(", ")} ${plan.yours.length === 1 ? "is" : "are"} yours to do.` : "";
  // Required fields still empty (a section it didn't prepare for): learned, filled by AI, or left to you.
  // A form in pages (LinkedIn Easy Apply) is gone through to its review page; questions for you there send
  // it to the app instead, unsent. A page it can't get past otherwise is where it stops for you.
  let extra: Awaited<ReturnType<typeof fillOpenFields>>;
  let stopped = false;
  if (paged) {
    const walk = await walkPages(deps, app, steps, resumePath, mappings);
    if (walk.ask.length) return askInApp(deps, app, walk);
    missed.push(...walk.missed);
    stopped = !walk.reached;
    if (stopped) walk.left.push(STOPPED);
    extra = walk;
  } else extra = await fillOpenFields(deps, app, steps, resumePath, mappings);
  extra.ai.unshift(...recovered.ai);
  extra.learned.unshift(...recovered.learned);
  // A prepared field filled with another value is checked as that value, not the prepared one.
  const other = new Set([...recovered.ai, ...recovered.learned].map((e) => e.step.fieldName));
  const prepared = planSteps.filter((s) => !other.has(s.fieldName));
  const list = (labels: string[]) => labels.map((m) => `"${m}"`).join(", ");
  const byAi = extra.ai.length ? ` Filled by AI from your profile, check them: ${list(extra.ai.map((e) => e.label))}.` : "";
  // Required fields it tried and couldn't fill (a box that wouldn't take the value) are left to you too,
  // with the rest of the form filled, rather than handing the whole application back.
  // Once each: a page walked more than once (LinkedIn) reports the same field each time.
  const left = [...new Set([...missed, ...extra.left])];
  const named = left.filter((l) => l !== STOPPED);
  const leftForYou = named.length ? ` Left for you: ${list(named)}.` : "";
  // A form in pages that stopped partway isn't filled, and has no Submit button yet.
  const start = stopped ? "Not ready to submit: the runner stopped on a page of the form it couldn't get past." : "Filled.";
  const next = stopped
    ? "Finish the form in the Chrome window, then click Submit."
    : yours || left.length ? "Do that in the Chrome window, then click Submit." : "Check the Chrome window and click Submit.";
  // New AI answers and fields left to you always wait for you, even in auto mode; learned ones don't.
  const hold = extra.ai.length > 0 || left.length > 0;
  if (await driver.challenge()) return fail("The form shows a verification check. Finish it in the open Chrome window.");

  const answers = [...steps, ...extra.learned.map((e) => e.step), ...extra.ai.map((e) => e.step)].map((s) => ({ field: s.fieldName, label: s.label, value: s.kind === "resume" ? "resume" : s.kind === "decline" ? "declined" : s.value }));
  await addEvidence(db, {
    userId,
    applicationId: app.id,
    kind: "screenshot",
    png: await driver.screenshot(),
    detail: { answers, skipped, ai_filled: extra.ai.map((e) => ({ label: e.label, value: e.value })), left_for_you: left, resume_sha256: app.resume?.sha256 ?? null, resume_on_linkedin: onFile } as Json,
  });

  if (platform.mode === "auto" && !yours && !hold) {
    await setApplyStep(db, app.id, "submitting", `Submitting the form for ${where}.`);
    await driver.submit();
  } else {
    await waitForYou(deps, app, `${start}${yours}${byAi}${leftForYou}${except} ${next}`);
    await driver.focus();
  }

  const extraSteps = [...extra.learned, ...extra.ai].map((e) => e.step);
  const waitMs = yours || left.length ? YOUR_STEPS_WAIT_MS : undefined;
  // Boxes still empty, to answer in the app: a form in pages shows those on the page it's on; others list theirs.
  const remote: Remote = {
    leftNow: async () => {
      const shown = paged
        ? (await driver.pageQuestions!()).filter((q) => q.required && q.value.length === 0)
        : driver.openFields ? await driver.openFields([]) : [];
      return shown.filter((q) => q.kind !== "agreement").map(({ key, label, kind, options }) => ({ key, label, kind, options }));
    },
    fill: async (values) => {
      const open = await remote.leftNow().catch(() => [] as OpenField[]);
      const out = { filled: [] as string[], failed: [] as string[] };
      for (const [key, value] of Object.entries(values)) {
        if (!value.length || !value.some((v) => v.trim())) continue;
        const field = open.find((x) => x.key === key) ?? { key, label: key.replace(/^q:/, ""), kind: "text" as const, options: [] };
        if (await driver.fill(stepFor(field, value, field.label), resumePath)) {
          out.filled.push(field.label);
          // Kept as yours, so a retry (and other forms at this company) fill it.
          await recordFieldOutcome(
            db, userId, { ats: app.job.source, company: extra.company },
            { fieldName: key, label: field.label, filled: value, final: undefined },
            { fieldName: key, label: field.label, value, learned: true, confirmations: 0, source: "you" },
          ).catch((err) => log(`${app.id}: couldn't keep your answer to "${field.label}": ${(err as Error).message}`));
        } else out.failed.push(field.label);
      }
      // A form in pages goes on while its page has nothing required empty: to the review page, or the next stop.
      for (let page = 0; paged && page < MAX_PAGES; page++) {
        if ((await remote.leftNow()).length) break;
        const moved = await driver.nextPage!(resumePath);
        if (moved !== "next") break;
      }
      return out;
    },
  };
  if (!(platform.mode === "auto" && !yours && !hold)) await deps.reportLeft?.(app.id, await remote.leftNow().catch(() => [])).catch(() => undefined);
  // Filled: the next application can be filled in another tab while this one waits for you.
  deps.filled?.(true, !!yours || left.length > 0);
  let waited = await waitForConfirmation(deps, [...prepared, ...extraSteps], app, platform, waitMs, remote, platform.mode === "auto" && !yours && !hold);
  if ("closed" in waited) return fail("The Chrome tab was closed before submitting.");
  if ("handBack" in waited) return { ...(await handBack(deps, app, "Handed back from the app.")), closeTab: true };
  const refusal = "refused" in waited ? waited.refused : null;
  if (refusal && FINAL_REFUSAL.test(refusal)) return notTaken(deps, app, refusal);
  if ("refused" in waited) {
    // The site's own advice when it refuses one by mistake (Ashby's spam check): wait a few minutes and
    // submit again. Done once, with the same answers; a second refusal hands it back.
    const first = waited.refused;
    log(`${app.id}: the site refused the submission ("${first}"); filling it again to submit once more`);
    await setApplyStep(db, app.id, "submitting", `The site refused the submission ("${first}"). Submitting once more in a couple of minutes, as it suggests.`);
    await (deps.sleep ?? defaultSleep)(deps.resubmitWaitMs ?? RESUBMIT_WAIT_MS);
    // Filled again in its turn, so it doesn't fill alongside another tab.
    const endTurn = await (deps.fillTurn?.() ?? Promise.resolve(() => {}));
    try {
      if ((await driver.open(url)) !== "ok") return fail("After refusing the submission, the posting has no application form any more.");
      // The same answers again, with any text you changed in the form before submitting.
      const shown = waited.last ?? {};
      for (const step of [...steps.filter((x) => !other.has(x.fieldName)), ...extraSteps]) {
        const typed = step.kind === "text" && shown[step.fieldName] ? { ...step, value: shown[step.fieldName] } : step;
        if (!(await driver.fill(typed, resumePath)) && step.required) log(`${app.id}: couldn't fill "${step.label}" again`);
      }
      if (yours || left.length) {
        await waitForYou(deps, app, `The site refused the first submission, so the form is filled again.${yours}${leftForYou} Do that in the Chrome window, then click Submit.`);
        await driver.focus();
      } else {
        await driver.submit();
      }
    } finally {
      endTurn();
    }
    waited = await waitForConfirmation(deps, [...prepared, ...extraSteps], app, platform, waitMs, remote, !(yours || left.length));
    if ("closed" in waited) return fail("The Chrome tab was closed before submitting.");
    if ("handBack" in waited) return { ...(await handBack(deps, app, "Handed back from the app.")), closeTab: true };
    if ("refused" in waited) return fail(`The site refused the submission twice, the second time a few minutes later: "${waited.refused}"`);
  }
  if ("timedOut" in waited) {
    const within = yours ? "an hour" : "30 minutes";
    // Sent without a confirmation page: Submitted, so it's never filled and announced again.
    if (waited.submitted) return submittedUnconfirmed(deps, app, platform, within);
    const reason = waited.tried
      ? `Submit was clicked, but the form was still showing after ${within}: it didn't go through.`
      : `Nobody submitted the form within ${within}.`;
    return { ...(await fail(reason)), closeTab: true };
  }

  const changed = platform.mode === "auto" ? [] : changedFields(prepared, waited.last);
  // What it learns: an AI or learned value you left as it was counts toward keeping it; one you changed is kept as you wrote it.
  for (const e of [...extra.learned, ...extra.ai]) {
    await recordFieldOutcome(
      db,
      userId,
      { ats: app.job.source, company: extra.company },
      { fieldName: e.step.fieldName, label: e.label, filled: e.value, final: waited.last[e.step.fieldName] },
      extra.mappings.get(e.step.fieldName),
    ).catch((err) => log(`${app.id}: couldn't record what was learned for "${e.label}": ${(err as Error).message}`));
  }
  // On LinkedIn your answers from the app are kept for every form that asks (as you left them in Chrome).
  if (paged) {
    for (const step of prepared) {
      const value = stepAnswer(step);
      if (!value) continue;
      await recordFieldOutcome(
        db, userId, { ats: app.job.source, company: extra.company },
        { fieldName: step.fieldName, label: step.label, filled: value, final: waited.last[step.fieldName] },
        { fieldName: step.fieldName, label: step.label, value, learned: true, confirmations: 0, source: "you" },
      ).catch((err) => log(`${app.id}: couldn't record your answer to "${step.label}": ${(err as Error).message}`));
    }
  }
  await addEvidence(db, {
    userId,
    applicationId: app.id,
    kind: "confirmation_page",
    png: await driver.screenshot(),
    textExcerpt: waited.text.slice(0, 500),
    detail: { changed } as Json,
  });
  await setApplyStep(db, app.id, null, (changed.length ? `Submitted; you changed ${changed.join(", ")}.` : "Submitted by the apply runner.") + except);
  await transition(db, app.id, "submitted", "worker:apply", { mode: platform.mode, changed });
  await updatePlatform(db, userId, app.job.source, changed.length
    ? { clean_streak: 0, mode: "supervised" }
    : { clean_streak: platform.clean_streak + 1 });
  log(`${app.id}: submitted${changed.length ? ` (changed: ${changed.join(", ")})` : ""}`);
  await notify(db, userId, {
    kind: "submitted", title: `Submitted: ${app.job.title} at ${app.job.company_name}`,
    body: changed.length ? `You changed ${changed.join(", ")}.` : null, href: applicationHref(app.id), applicationId: app.id,
  });
  return { result: "submitted", changed };
}

/** The user's platforms with whether auto mode is unlocked, for settings. */
export async function loadPlatforms(db: Db, userId: string) {
  const rows = await listPlatforms(db, userId);
  const byAts = new Map(rows.map((r) => [r.ats, r]));
  return APPLY_ATS.map((ats) => {
    const row = byAts.get(ats);
    const streak = row?.clean_streak ?? 0;
    const required = row?.required_streak ?? 3;
    return { ats, mode: row?.mode ?? "supervised", streak, required, canAuto: streak >= required };
  });
}

/** Switches a platform between supervised and auto (auto only once its streak is earned). */
export async function setPlatformMode(db: Db, userId: string, ats: string, mode: "supervised" | "auto"): Promise<void> {
  await getPlatform(db, userId, ats);
  await updatePlatform(db, userId, ats, { mode });
}

/** Sends an application the runner handed back to it again (after you fixed what stopped it, say). */
export async function retryApply(db: Db, userId: string, applicationId: string): Promise<void> {
  const app = await getApplication(db, userId, applicationId);
  if (!app) throw new ValidationError("That application is gone.");
  if (app.status !== "manual" || !canRetry(app.job.source, app.apply_note)) {
    throw new ValidationError("Only applications the apply runner handed back can go to it again.");
  }
  await setApplyStep(db, app.id, null, null);
  await transition(db, app.id, "approved", "user:retry_apply");
}

/** The note on an application the runner was stopped in the middle of. */
export const STOPPED_NOTE =
  "The apply runner was stopped before this was submitted. Retry it, or move it to Submitted if you submitted it yourself.";

/**
 * Hands back applications a runner was in the middle of: its own when it's stopped (Ctrl+C, the
 * terminal closed: `only`), and at start-up any a crash left behind that no other running runner has
 * open (`othersOpen`, `changedBefore`). They go to Runner stuck rather than back to Approved, since
 * you may have submitted the open form yourself.
 *
 * @returns How many were handed back.
 */
export async function handBackUnfinished(
  db: Db,
  userId: string,
  opts: { only?: Iterable<string>; othersOpen?: ReadonlySet<string>; changedBefore?: Date } = {},
): Promise<number> {
  const only = opts.only ? new Set(opts.only) : null;
  const ids = (await listUnfinished(db, userId))
    // A runner stopping hands back its own; one starting, what no other running runner has open (and nothing
    // claimed a moment ago, which its runner may not have reported yet).
    .filter((a) => !only || only.has(a.id))
    .filter((a) => !opts.othersOpen?.has(a.id))
    .filter((a) => !opts.changedBefore || a.updated_at < opts.changedBefore.toISOString())
    .map((a) => a.id);
  for (const id of ids) {
    await setApplyStep(db, id, null, STOPPED_NOTE);
    await transition(db, id, "manual", "worker:stopped", { reason: STOPPED_NOTE });
  }
  return ids.length;
}

/** Whether "Try the runner again" applies: a runner site and a hand-back reason from the runner. */
export const canRetry = (source: string, applyNote: string | null) =>
  (APPLY_ATS as readonly string[]).includes(source) && applyNote != null;
