// The runner's LinkedIn outreach: after you apply, it looks on LinkedIn for who to reach about the application
// (Claude picks them, in the app); when you ask from the app, it fills in a connection request or, once they've
// accepted, your message on their profile and waits for Send (yours in Chrome, or the app's); and now and then it
// reads your connections to see who accepted. Only while LinkedIn work is on and nothing else is on LinkedIn.
import type { BrowserContext, Page } from "playwright-core";
import type { Db } from "@/server/db/types";
import {
  pressSendMessage,
  pressSendRequest,
  readConnections,
  requestState,
  searchPeople,
  startMessage,
  startRequest,
  messageState,
  type PersonCard,
} from "@/server/integrations/browser/linkedin-connect";
import {
  claimContact,
  contactOutcome,
  hasPendingRequests,
  markAccepted,
  nextPeopleSearch,
  notesRunOut,
  runnerContacts,
  WAIT_MS,
  type ContactOutcome,
  type RunnerContact,
  type SearchResult,
} from "@/server/modules/outreach/linkedin-outreach";
import { nextRecruiterSearch } from "@/server/modules/outreach/recruiters";

/** How often it looks for the next application to find people for. */
export const PEOPLE_SEARCH_EVERY_MS = 10 * 60_000;
/** How often it reads your connections for accepted requests (while some wait). */
export const CONNECTIONS_EVERY_MS = 12 * 3_600_000;
/** Requests or messages filled in at once, waiting for Send. */
const MAX_OPEN = 3;
/** The least time between opening one profile and the next, as a person would. */
const BETWEEN_PROFILES_MS = 20_000;

/** What the outreach needs from the runner. */
export type OutreachDeps = {
  db: Db;
  userId: string;
  chrome: () => Promise<BrowserContext>;
  log: (line: string) => void;
  /** Tells the desktop app (a notice). */
  notice: (title: string, body: string) => void;
  askApp: <T>(path: string, input: unknown, timeoutMs?: number) => Promise<T>;
  /** Stops all LinkedIn work: a check or a sign-in is yours to deal with. */
  pauseLinkedIn: (why: string, signIn?: boolean) => Promise<void>;
  /** Whether LinkedIn work may go on now: on, not paused, nothing else on LinkedIn open or searching. */
  linkedinFree: () => boolean;
};

type Open = { page: Page; kind: "request" | "message"; withNote: boolean; since: number; name: string; sendTries: number };

/** The runner's outreach: a fast tick for what you ask from the app, and slower work for searches and connections. */
export function createOutreach(deps: OutreachDeps) {
  const { db, userId, log } = deps;
  /** Contacts filled in on a profile, waiting for Send, by id. */
  const open = new Map<string, Open>();
  let filling = false;
  let lastProfileAt = 0;
  let lastPeopleSearch = 0;
  let lastConnections = 0;
  /** A people search or a connections read in its own tab. */
  let working: Promise<void> | null = null;

  const done = async (id: string, outcome: ContactOutcome, closeTab = true) => {
    const o = open.get(id);
    open.delete(id);
    await contactOutcome(db, userId, id, outcome, new Date()).catch((err) => log(`outreach: couldn't save ${id}: ${(err as Error).message}`));
    if (closeTab && o) await o.page.close().catch(() => undefined);
  };

  /** Fills in one asked-for request or message on the person's profile, in a tab of its own. */
  const fill = async (c: RunnerContact) => {
    if (!c.link_url) return done(c.id, { kind: "back", note: "There's no LinkedIn profile for them." });
    const page = await (await deps.chrome()).newPage();
    lastProfileAt = Date.now();
    const name = c.person_name ?? "them";
    try {
      if (c.status === "accepted") {
        const res = await startMessage(page, c.link_url, c.message_draft ?? "");
        if (res.kind === "blocked") {
          await page.close().catch(() => undefined);
          await deps.pauseLinkedIn(res.why === "signed_out" ? "The runner's Chrome isn't signed in to LinkedIn." : "LinkedIn showed a security check.", res.why === "signed_out");
          return done(c.id, { kind: "back", note: "LinkedIn stopped the runner (a sign-in or a security check)." });
        }
        if (res.kind === "no_message") return done(c.id, { kind: "back", note: "Their profile had no Message button: you may not be connected yet." });
        open.set(c.id, { page, kind: "message", withNote: false, since: Date.now(), name, sendTries: 0 });
      } else {
        const res = await startRequest(page, c.link_url, c.with_note ? c.draft : null);
        if (res.kind === "blocked") {
          await page.close().catch(() => undefined);
          await deps.pauseLinkedIn(res.why === "signed_out" ? "The runner's Chrome isn't signed in to LinkedIn." : "LinkedIn showed a security check.", res.why === "signed_out");
          return done(c.id, { kind: "back", note: "LinkedIn stopped the runner (a sign-in or a security check)." });
        }
        if (res.kind === "pending") return done(c.id, { kind: "already", status: "requested" });
        if (res.kind === "connected") return done(c.id, { kind: "already", status: "accepted" });
        if (res.kind === "no_connect") return done(c.id, { kind: "back", note: "Their profile had no Connect button: open it and connect yourself, then mark it sent." });
        if (res.notesOut) {
          log("outreach: LinkedIn says no connection notes are left this month; requests go without one");
          await notesRunOut(db, userId, new Date()).catch(() => undefined);
        }
        open.set(c.id, { page, kind: "request", withNote: res.withNote, since: Date.now(), name, sendTries: 0 });
      }
      await contactOutcome(db, userId, c.id, { kind: "waiting" }, new Date());
      log(`outreach: ${c.status === "accepted" ? "message" : "connection request"} to ${name} (${c.company ?? ""}) filled in; waiting for Send`);
      deps.notice(c.status === "accepted" ? "Message ready to send" : "Connection request ready to send", `To ${name}: press Send in Chrome, or Send in the app.`);
    } catch (err) {
      log(`outreach: couldn't fill in ${name}: ${(err as Error).message}`);
      await page.close().catch(() => undefined);
      await done(c.id, { kind: "back", note: "Something on their profile didn't load. Try again." });
    }
  };

  /** What's asked from the app and what's open: Send pressed, sent, closed, or waited too long. Every few seconds. */
  const tick = async () => {
    const asked = await runnerContacts(db, userId).catch(() => null);
    if (!asked) return;
    const byId = new Map(asked.map((c) => [c.id, c]));
    for (const [id, o] of [...open]) {
      const c = byId.get(id);
      // Cancelled from the app (or skipped): the tab goes.
      if (!c || (c.runner_step !== "waiting_for_you" && c.runner_step !== "send")) {
        open.delete(id);
        await o.page.close().catch(() => undefined);
        continue;
      }
      if (c.runner_step === "send" && o.sendTries === 0) {
        const pressed = o.kind === "request" ? await pressSendRequest(o.page).catch(() => false) : await pressSendMessage(o.page).catch(() => false);
        if (!pressed) log(`outreach: no Send to press for ${o.name}`);
      }
      const state = o.kind === "request" ? await requestState(o.page).catch(() => "closed" as const) : await messageState(o.page).catch(() => "closed" as const);
      if (state === "sent") {
        log(`outreach: ${o.kind === "request" ? "connection request" : "message"} to ${o.name} sent`);
        await done(id, { kind: "sent", withNote: o.withNote });
      } else if (state === "closed" || state === "dismissed") {
        await done(id, { kind: "back", note: "It was closed before Send." });
      } else if (c.runner_step === "send" && ++o.sendTries >= 3) {
        // (Given a few looks: LinkedIn can take a moment to show it went.)
        await done(id, { kind: "back", note: "Send didn't go through: open their profile and send it yourself." }, false);
      } else if (Date.now() - o.since > WAIT_MS) {
        await done(id, { kind: "back", note: "Nobody pressed Send within 30 minutes." });
      }
    }
    // Left half-done by a runner that stopped (on this computer or another): put back once it's long past waiting.
    for (const c of asked) {
      const stale = c.runner_step !== "fill" && !open.has(c.id) && !(filling && c.runner_step === "filling");
      if (stale && Date.parse(c.runner_step_at ?? "") < Date.now() - WAIT_MS - 5 * 60_000) await done(c.id, { kind: "back", note: "The runner stopped before Send." });
    }
    // One fill at a time, a while apart, only while LinkedIn is free and few are waiting.
    if (filling || open.size >= MAX_OPEN || !deps.linkedinFree() || Date.now() - lastProfileAt < BETWEEN_PROFILES_MS) return;
    const next = asked.find((c) => c.runner_step === "fill");
    if (!next || !(await claimContact(db, next.id, new Date()).catch(() => false))) return;
    filling = true;
    try {
      await fill(next);
    } finally {
      filling = false;
    }
  };

  /** Looks up the next sent application's people on LinkedIn and has the app pick who to reach. */
  const findPeople = async () => {
    // An application's people come first; then a recruiter at one of this week's companies.
    const search = (await nextPeopleSearch(db, userId, new Date())) ?? (await nextRecruiterSearch(db, userId, new Date()));
    if (!search) return;
    const page = await (await deps.chrome()).newPage();
    try {
      const results: SearchResult[] = [];
      for (const s of search.searches) {
        const res = await searchPeople(page, s.keywords);
        if (res.blocked) {
          await deps.pauseLinkedIn(res.blocked === "signed_out" ? "The runner's Chrome isn't signed in to LinkedIn." : "LinkedIn showed a security check while looking for people.", res.blocked === "signed_out");
          return;
        }
        results.push(...res.people.map((p: PersonCard) => ({ role: s.role, url: p.url, text: p.text })));
      }
      const saved = await deps.askApp<{ saved: number }>("/api/runner/outreach-people", { applicationId: search.applicationId, targetId: search.targetId, results });
      log(`outreach: ${search.company}: ${saved.saved ? `${saved.saved} to reach` : "nobody to reach"} (from ${results.length} results)`);
    } finally {
      await page.close().catch(() => undefined);
    }
  };

  /** Reads your connections for requests they've accepted. */
  const checkAccepted = async () => {
    if (!(await hasPendingRequests(db, userId))) return;
    const page = await (await deps.chrome()).newPage();
    try {
      const res = await readConnections(page);
      if (res.blocked) {
        await deps.pauseLinkedIn(res.blocked === "signed_out" ? "The runner's Chrome isn't signed in to LinkedIn." : "LinkedIn showed a security check.", res.blocked === "signed_out");
        return;
      }
      const n = await markAccepted(db, userId, res.urls, new Date());
      if (n) log(`outreach: ${n} accepted your connection request; their message is ready`);
    } finally {
      await page.close().catch(() => undefined);
    }
  };

  /** The slower work, from the main loop: one at a time, in the background, only while LinkedIn is free. */
  const background = () => {
    if (working || filling || !deps.linkedinFree()) return;
    const now = Date.now();
    if (now - lastPeopleSearch >= PEOPLE_SEARCH_EVERY_MS) {
      lastPeopleSearch = now;
      working = findPeople().catch((err) => log(`outreach: looking for people failed: ${(err as Error).message}`)).finally(() => (working = null));
    } else if (now - lastConnections >= CONNECTIONS_EVERY_MS) {
      lastConnections = now;
      working = checkAccepted().catch((err) => log(`outreach: reading connections failed: ${(err as Error).message}`)).finally(() => (working = null));
    }
  };

  return {
    tick,
    background,
    /** Requests or messages waiting for Send in a tab. */
    openCount: () => open.size,
    /** Whether it's doing something in Chrome right now. */
    busy: () => filling || !!working || open.size > 0,
    /** Puts back what's open (the runner is stopping). */
    async stop() {
      await working;
      for (const id of [...open.keys()]) await done(id, { kind: "back", note: "The runner stopped before Send." });
    },
  };
}
