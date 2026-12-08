import { describe, expect, it } from "vitest";
import { runnerControlSchema } from "@/server/modules/apply/runner-control";
import { LINKEDIN_SEARCH_MS } from "@/server/modules/discovery/linkedin-search-turn";
import {
  afterControlChange,
  afterUpdateCheck,
  idleForUpdate,
  linkedinMayStart,
  maySearchLinkedIn,
  mayStartAnother,
  searchAgainSoon,
  signInTabState,
  type LinkedInState,
} from "./runner-decisions";

const NOW = Date.parse("2026-12-03T12:00:00Z");
const MIN = 60_000;
const free: LinkedInState = { on: true, pausedWhy: null, appPaused: false, searching: false, openSources: [] };
const caps = { perHour: 4, perDay: 20 };
/** sentSince answering from a list of send times, and counting how often it was asked. */
const sent = (times: number[]) => {
  const asked: Date[] = [];
  const fn = async (since: Date) => {
    asked.push(since);
    return times.filter((t) => t >= since.getTime()).length;
  };
  return Object.assign(fn, { asked });
};

describe("mayStartAnother", () => {
  const base = { stopping: false, update: null, paused: false, open: 0, maxOpen: 4 };
  it("starts another while there's room", () => {
    expect(mayStartAnother(base)).toBe(true);
    expect(mayStartAnother({ ...base, open: 3 })).toBe(true);
  });
  it("starts none at the most open, paused, stopping, or with an update waiting", () => {
    expect(mayStartAnother({ ...base, open: 4 })).toBe(false);
    expect(mayStartAnother({ ...base, paused: true })).toBe(false);
    expect(mayStartAnother({ ...base, stopping: true })).toBe(false);
    expect(mayStartAnother({ ...base, update: "pull" })).toBe(false);
    expect(mayStartAnother({ ...base, update: "restart" })).toBe(false);
  });
});

describe("linkedinMayStart", () => {
  it("starts one when on, free and under the caps", async () => {
    expect(await linkedinMayStart(free, caps, [], sent([]), NOW)).toBe(true);
  });

  it("starts none while off, paused (by the runner or the app), searching, or one is open, without asking the database", async () => {
    const counts = sent([]);
    for (const s of [
      { ...free, on: false },
      { ...free, pausedWhy: "LinkedIn showed a security check while applying." },
      { ...free, appPaused: true },
      { ...free, searching: true },
      { ...free, openSources: ["greenhouse", "linkedin"] },
    ]) expect(await linkedinMayStart(s, caps, [], counts, NOW)).toBe(false);
    expect(counts.asked).toEqual([]);
    // Other sites open don't hold it up.
    expect(await linkedinMayStart({ ...free, openSources: ["greenhouse", "ashby"] }, caps, [], sent([]), NOW)).toBe(true);
  });

  it("stops at the hourly cap of sent applications, counting only the last hour", async () => {
    const inHour = [5, 10, 20, 50].map((m) => NOW - m * MIN);
    expect(await linkedinMayStart(free, caps, [], sent(inHour), NOW)).toBe(false);
    expect(await linkedinMayStart(free, caps, [], sent([...inHour.slice(1), NOW - 61 * MIN]), NOW)).toBe(true);
  });

  it("stops at twice the hourly cap of forms opened in the last hour, sent or not", async () => {
    const opens = Array.from({ length: 8 }, (_, i) => NOW - (i + 1) * 5 * MIN);
    expect(await linkedinMayStart(free, caps, opens, sent([]), NOW)).toBe(false);
    expect(await linkedinMayStart(free, caps, [...opens.slice(1), NOW - 2 * 60 * MIN], sent([]), NOW)).toBe(true);
  });

  it("stops at the daily cap", async () => {
    const day = Array.from({ length: 20 }, (_, i) => NOW - (2 + i) * 60 * MIN);
    expect(await linkedinMayStart(free, caps, [], sent(day), NOW)).toBe(false);
    expect(await linkedinMayStart(free, caps, [], sent(day.slice(1)), NOW)).toBe(true);
  });
});

describe("maySearchLinkedIn", () => {
  it("takes the search turn only when on, free of LinkedIn and nothing paused", () => {
    expect(maySearchLinkedIn({ ...free, paused: false })).toBe(true);
    expect(maySearchLinkedIn({ ...free, openSources: ["lever"], paused: false })).toBe(true);
    expect(maySearchLinkedIn({ ...free, paused: true })).toBe(false);
    expect(maySearchLinkedIn({ ...free, on: false, paused: false })).toBe(false);
    expect(maySearchLinkedIn({ ...free, searching: true, paused: false })).toBe(false);
    expect(maySearchLinkedIn({ ...free, appPaused: true, paused: false })).toBe(false);
    expect(maySearchLinkedIn({ ...free, pausedWhy: "signed out", paused: false })).toBe(false);
    expect(maySearchLinkedIn({ ...free, openSources: ["linkedin"], paused: false })).toBe(false);
  });
});

describe("signInTabState", () => {
  const tab = (url: string, closed = false) => ({ isClosed: () => closed, url: () => url });
  const never = async (): Promise<string | null> => {
    throw new Error("not asked");
  };

  it("sees a tab you closed", async () => {
    expect(await signInTabState(tab("https://www.linkedin.com/login", true), never)).toBe("closed");
  });

  it("waits while you're off LinkedIn (Google's sign-in, say), without looking further", async () => {
    expect(await signInTabState(tab("https://accounts.google.com/"), never)).toBe("waiting");
  });

  it("waits while LinkedIn still says signed out or shows a check, or can't be read", async () => {
    expect(await signInTabState(tab("https://www.linkedin.com/login"), async () => "signed_out")).toBe("waiting");
    expect(await signInTabState(tab("https://www.linkedin.com/checkpoint/challenge"), async () => "challenge")).toBe("waiting");
    expect(await signInTabState(tab("https://www.linkedin.com/feed/"), never)).toBe("waiting");
  });

  it("goes on once you're signed in", async () => {
    expect(await signInTabState(tab("https://www.linkedin.com/feed/"), async () => null)).toBe("signed_in");
  });
});

describe("searchAgainSoon", () => {
  it("makes the next search due in 10 minutes", () => {
    expect(Date.parse(searchAgainSoon(NOW)) + LINKEDIN_SEARCH_MS - NOW).toBe(10 * MIN);
  });
});

describe("idleForUpdate", () => {
  const idle = { update: "pull" as const, open: 0, waiting: 0, searching: false, signInTab: false };
  it("updates once an update waits and nothing is open", () => {
    expect(idleForUpdate(idle)).toBe(true);
    expect(idleForUpdate({ ...idle, update: "restart" })).toBe(true);
  });
  it("waits for every form, search and sign-in tab; nothing to do without an update", () => {
    expect(idleForUpdate({ ...idle, update: null })).toBe(false);
    expect(idleForUpdate({ ...idle, open: 1 })).toBe(false);
    expect(idleForUpdate({ ...idle, waiting: 1 })).toBe(false);
    expect(idleForUpdate({ ...idle, searching: true })).toBe(false);
    expect(idleForUpdate({ ...idle, signInTab: true })).toBe(false);
  });
});

describe("afterUpdateCheck", () => {
  const was = { update: null, updateBlocked: null, behind: false };
  it("changes nothing when the check failed", () => {
    expect(afterUpdateCheck(null, { ...was, updateBlocked: "x" })).toEqual({ ...was, updateBlocked: "x", logs: [] });
  });

  it("waits to pull newer code, saying so once", () => {
    const first = afterUpdateCheck({ kind: "pull", remote: "abcdef1234567" }, was);
    expect(first).toMatchObject({ update: "pull", behind: true, updateBlocked: null });
    expect(first.logs).toHaveLength(1);
    expect(first.logs[0]).toMatch(/^update: newer code is on GitHub \(abcdef1\)/);
    expect(afterUpdateCheck({ kind: "pull", remote: "abcdef1234567" }, { ...was, update: "pull" }).logs).toEqual([]);
  });

  it("waits to restart on code you pulled", () => {
    expect(afterUpdateCheck({ kind: "restart" }, was)).toMatchObject({ update: "restart", behind: true, logs: [expect.stringMatching(/restarting on the folder's new code/)] });
  });

  it("says once why it won't pull, and clears that when it's gone", () => {
    const blocked = afterUpdateCheck({ kind: "blocked", why: "the folder has uncommitted changes" }, was);
    expect(blocked).toMatchObject({ update: null, behind: false, updateBlocked: "the folder has uncommitted changes" });
    expect(blocked.logs).toEqual(["update: newer code is on GitHub, but the folder has uncommitted changes; pull it yourself, then restart"]);
    expect(afterUpdateCheck({ kind: "blocked", why: "the folder has uncommitted changes" }, { ...was, updateBlocked: blocked.updateBlocked }).logs).toEqual([]);
    expect(afterUpdateCheck({ kind: "none" }, { ...was, updateBlocked: blocked.updateBlocked })).toMatchObject({ updateBlocked: null, logs: [] });
  });
});

describe("afterControlChange", () => {
  const startedAt = "2026-12-03T10:00:00.000Z";
  const control = (c: Record<string, unknown> = {}) => runnerControlSchema.parse(c);
  const r = { startedAt, update: null, autoUpdate: true };

  it("does nothing when nothing changed", () => {
    expect(afterControlChange(control(), control(), r)).toEqual({ logs: [], restart: false, reportNow: false });
  });

  it("logs a pause or LinkedIn pause from the app and reports it at once", () => {
    expect(afterControlChange(control(), control({ paused: true }), r)).toEqual({ logs: ["paused from the app: no new applications start (what's open stays open)"], restart: false, reportNow: true });
    expect(afterControlChange(control({ paused: true }), control(), r).logs).toEqual(["resumed from the app"]);
    expect(afterControlChange(control(), control({ linkedin_paused: true }), r)).toMatchObject({ logs: ["linkedin: paused from the app"], reportNow: true });
  });

  it("logs this runner turned off or on from the app and reports it at once, not another's", () => {
    const mine = { ...r, runnerId: "mac" };
    expect(afterControlChange(control(), control({ off: ["mac"] }), mine)).toEqual({ logs: [expect.stringMatching(/^turned off from the app/)], restart: false, reportNow: true });
    expect(afterControlChange(control({ off: ["mac"] }), control(), mine).logs).toEqual(["turned back on from the app"]);
    expect(afterControlChange(control(), control({ off: ["pc"] }), mine)).toEqual({ logs: [], restart: false, reportNow: false });
  });

  it("restarts when asked after it started, if it can restart itself", () => {
    const asked = control({ restart_at: "2026-12-03T11:00:00.000Z" });
    expect(afterControlChange(control(), asked, r)).toMatchObject({ restart: true, reportNow: false });
    // Asked before it started: that restart was this one.
    expect(afterControlChange(control(), control({ restart_at: "2026-12-03T09:00:00.000Z" }), r).restart).toBe(false);
    // Already restarting or updating: nothing more.
    expect(afterControlChange(control(), asked, { ...r, update: "pull" })).toEqual({ logs: [], restart: false, reportNow: false });
  });

  it("says once that it can't restart itself when it wasn't started to", () => {
    const asked = control({ restart_at: "2026-12-03T11:00:00.000Z" });
    const first = afterControlChange(control(), asked, { ...r, autoUpdate: false });
    expect(first.restart).toBe(false);
    expect(first.logs).toEqual([expect.stringMatching(/can't restart itself/)]);
    expect(afterControlChange(asked, asked, { ...r, autoUpdate: false }).logs).toEqual([]);
  });
});
