// What the desktop app does when the runner exits (main.ts acts on it): from the exit code the runner chose and
// why the app stopped it, if it did.
import { RESTART_EXIT } from "../../workers/apply-update";
import { SIGNED_OUT_EXIT, TOO_MANY_EXIT } from "../../workers/runner-messages";

/** Why the app stopped the runner on purpose (Stop, Sign out, the LinkedIn setting), or null. */
export type StopReason = "stop" | "sign_out" | "linkedin" | null;

/**
 * - quit: the app is quitting, and goes on with it
 * - sign_in: signed out (by the runner's exit code or from the menu): ask to sign in
 * - stopped: stopped from the menu: stays stopped
 * - start_now: an update restart, or a setting it reads at start changed: start it again at once
 * - too_many: the most runners already run on the account: try again in a while
 * - failure: anything else, which counts toward the restart limit
 */
export type ExitPlan = "quit" | "sign_in" | "stopped" | "start_now" | "too_many" | "failure";

/** More runner restarts than this in 10 minutes means something is wrong: it stops and says so. */
export const MAX_RESTARTS = 3;
const RESTART_WINDOW_MS = 10 * 60_000;

/** What to do after the runner exited with `code`. */
export function exitPlan(code: number | null, why: StopReason, quitting: boolean): ExitPlan {
  if (quitting) return "quit";
  if (code === SIGNED_OUT_EXIT || why === "sign_out") return "sign_in";
  if (why === "stop") return "stopped";
  if (code === RESTART_EXIT || why === "linkedin") return "start_now";
  if (code === TOO_MANY_EXIT) return "too_many";
  return "failure";
}

/** Whether the failures so far (their times, this one included) are too many to keep starting it again right away. */
export function tooManyRestarts(failures: number[], now: number): boolean {
  return failures.filter((t) => t > now - RESTART_WINDOW_MS).length > MAX_RESTARTS;
}
