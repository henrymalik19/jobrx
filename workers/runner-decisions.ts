// The apply runner's decisions (workers/apply.ts acts on them): whether a new application or a LinkedIn search may
// start, what an update check and a change from the app mean, when it's idle enough to update, and what LinkedIn's
// sign-in tab says. Nothing here touches Chrome, the database or the clock by itself, so each can be tested.
import { restartAsked, type RunnerControl } from "@/server/modules/apply/runner-control";
import type { UpdateStep } from "@/server/modules/apply/self-update";
import { LINKEDIN_SEARCH_MS } from "@/server/modules/discovery/linkedin-search-turn";
import { shortSha } from "@/shared/version";

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/** The update step waiting for the runner to be idle: pull newer code, or restart on the folder's. */
export type PendingUpdate = "pull" | "restart" | null;

/** Whether the poll may start another application now. */
export function mayStartAnother(s: { stopping: boolean; update: PendingUpdate; paused: boolean; open: number; maxOpen: number }): boolean {
  // An update waiting: no new ones, so what's open finishes and it restarts (with more always ready, it never would).
  return !(s.stopping || s.update || s.paused || s.open >= s.maxOpen);
}

/** What LinkedIn work this runner may do: on, and not paused by itself or from the app. */
export type LinkedInState = {
  on: boolean;
  /** Why the runner paused LinkedIn itself (a security check, signed out), or null. */
  pausedWhy: string | null;
  /** LinkedIn paused from the app. */
  appPaused: boolean;
  /** A LinkedIn search is running. */
  searching: boolean;
  /** The sites of the applications open now. */
  openSources: Iterable<string>;
};

/**
 * Whether another LinkedIn application may start: on, not paused, not searching, none open, and under the caps
 * (sent in the last hour and day; forms opened in the last hour, sent or not, at most twice the hourly cap, so
 * collecting questions stays at a person's pace). `sentSince` is asked only when the rest allow it.
 */
export async function linkedinMayStart(
  s: LinkedInState,
  caps: { perHour: number; perDay: number },
  opens: number[],
  sentSince: (since: Date) => Promise<number>,
  now: number,
): Promise<boolean> {
  // Not while searching: one thing on LinkedIn at a time, as a person would.
  if (!s.on || s.pausedWhy || s.appPaused || s.searching) return false;
  if ([...s.openSources].includes("linkedin")) return false;
  if ((await sentSince(new Date(now - HOUR_MS))) >= caps.perHour) return false;
  if (opens.filter((t) => t > now - HOUR_MS).length >= 2 * caps.perHour) return false;
  return (await sentSince(new Date(now - DAY_MS))) < caps.perDay;
}

/** Whether this runner may take LinkedIn's search turn now: on, free of LinkedIn, and nothing paused. */
export function maySearchLinkedIn(s: LinkedInState & { paused: boolean }): boolean {
  return !s.searching && s.on && !s.pausedWhy && !s.appPaused && !s.paused && ![...s.openSources].includes("linkedin");
}

/** Where LinkedIn's sign-in tab stands: closed by you, still signing in, or signed in. */
export type SignInTab = "closed" | "waiting" | "signed_in";

/**
 * Reads the sign-in tab: closed, still on the sign-in page (or a check while signing in, a code LinkedIn sent
 * you), or signed in. `blocked` is asked only once the tab is on LinkedIn; failing, it counts as still signed out.
 */
export async function signInTabState(tab: { isClosed(): boolean; url(): string }, blocked: () => Promise<string | null>): Promise<SignInTab> {
  if (tab.isClosed()) return "closed";
  if (!/linkedin\.com/i.test(tab.url())) return "waiting";
  return (await blocked().catch(() => "signed_out")) ? "waiting" : "signed_in";
}

/** The search time to save when the sign-in tab was closed unsigned: the next search comes in 10 minutes. */
export function searchAgainSoon(now: number): string {
  return new Date(now - LINKEDIN_SEARCH_MS + 10 * 60_000).toISOString();
}

/** Whether the runner is idle enough to update: nothing open, waiting, searching, or a sign-in tab left for you. */
export function idleForUpdate(s: { update: PendingUpdate; open: number; waiting: number; searching: boolean; signInTab: boolean }): boolean {
  return !!s.update && s.open === 0 && s.waiting === 0 && !s.searching && !s.signInTab;
}

/** What an update check found means for the runner: what's waiting, what's in the way, and what to log. */
export function afterUpdateCheck(
  step: (UpdateStep & { remote?: string | null }) | null,
  was: { update: PendingUpdate; updateBlocked: string | null | undefined; behind: boolean },
): { update: PendingUpdate; updateBlocked: string | null | undefined; behind: boolean; logs: string[] } {
  if (!step) return { ...was, logs: [] };
  const logs: string[] = [];
  const blocked = step.kind === "blocked" ? step.why : null;
  if (blocked && blocked !== was.updateBlocked) logs.push(`update: newer code is on GitHub, but ${blocked}; pull it yourself, then restart`);
  let { update, behind } = was;
  if (step.kind === "pull" || step.kind === "restart") {
    if (!update) logs.push(step.kind === "pull" ? `update: newer code is on GitHub (${shortSha(step.remote ?? "")}); updating once what's open is done (no new applications start meanwhile)` : "update: restarting on the folder's new code once what's open is done (no new applications start meanwhile)");
    update = step.kind;
    behind = true;
  }
  return { update, updateBlocked: blocked, behind, logs };
}

/**
 * What a change from the app (Applying: pause, LinkedIn, restart; Settings: this runner off or on) means: what to log, whether to restart once
 * idle, and whether to report at once so the app shows the runner went along with it.
 */
export function afterControlChange(
  was: RunnerControl,
  next: RunnerControl,
  r: { startedAt: string; update: PendingUpdate; autoUpdate: boolean; runnerId?: string },
): { logs: string[]; restart: boolean; reportNow: boolean } {
  const logs: string[] = [];
  if (next.paused !== was.paused) logs.push(next.paused ? "paused from the app: no new applications start (what's open stays open)" : "resumed from the app");
  const wasOff = !!r.runnerId && was.off.includes(r.runnerId);
  const isOff = !!r.runnerId && next.off.includes(r.runnerId);
  if (isOff !== wasOff) logs.push(isOff ? "turned off from the app: no new applications start here (what's open stays open)" : "turned back on from the app");
  if (next.linkedin_paused !== was.linkedin_paused) logs.push(next.linkedin_paused ? "linkedin: paused from the app" : "linkedin: resumed from the app");
  let restart = false;
  if (restartAsked(next, r.startedAt) && !r.update) {
    if (r.autoUpdate) {
      logs.push("restart asked from the app: restarting once what's open is done (no new applications start meanwhile)");
      restart = true;
    } else if (!restartAsked(was, r.startedAt)) logs.push("restart asked from the app, but this runner can't restart itself (start it with pnpm worker:apply)");
  }
  return { logs, restart, reportNow: next.paused !== was.paused || next.linkedin_paused !== was.linkedin_paused || isOff !== wasOff };
}
