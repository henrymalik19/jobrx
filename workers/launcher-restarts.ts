// What `pnpm worker:apply`'s launcher (apply-launcher.ts) does when the runner exits: start it again after an
// update restart, unless that happens too often; any other exit ends the launcher with the runner's code.
import { RESTART_EXIT } from "./apply-update";

/** More restarts than this in 10 minutes means something is wrong: it stops instead of looping. */
export const MAX_RESTARTS = 3;
const WINDOW_MS = 10 * 60_000;

/** Start the runner again, stop because it restarted too often, or end with the runner's exit code. */
export type LauncherStep = { kind: "restart" } | { kind: "too_many" } | { kind: "exit"; code: number };

/**
 * The launcher's next step after the runner exited with `code` (or was killed by `signal`). `restarts` are the
 * earlier restarts' times; a restart is added to it.
 */
export function afterRunnerExit(code: number | null, signal: string | null, restarts: number[], now: number): LauncherStep {
  if (code !== RESTART_EXIT) return { kind: "exit", code: code ?? (signal ? 1 : 0) };
  restarts.push(now);
  if (restarts.filter((t) => t > now - WINDOW_MS).length > MAX_RESTARTS) return { kind: "too_many" };
  return { kind: "restart" };
}
