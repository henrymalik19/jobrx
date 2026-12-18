// LinkedIn outreach in the runner's own Chrome, where you signed in to LinkedIn yourself: people searches, filling
// in a connection request (with a note) or a message on someone's profile, and reading your connections. It only
// fills things in: Send is pressed by you, or by the runner when you press Send in the app. A security check or
// a signed-out page stops it; it's never worked around.
import type { Locator, Page } from "playwright-core";
import { HUMAN, pause, typeInto, type Pace } from "./human";
import { linkedinBlocked } from "./linkedin-search";

/** A person's card from a people search: their profile and what it says (name, headline, where they work). */
export type PersonCard = { url: string; text: string };

/**
 * The people search for `keywords`. LinkedIn answers its people search without an origin with a 404, so it
 * names the one its own search uses when you switch to People.
 */
export function peopleSearchUrl(keywords: string): string {
  return `https://www.linkedin.com/search/results/people/?${new URLSearchParams({ keywords, origin: "SWITCH_SEARCH_VERTICAL" })}`;
}

/**
 * Reads the person cards on a page: each profile link once, with the text of the card around it (the biggest
 * block holding no other profile). Runs in the page, so it's plain script text (a compiled function could carry
 * helpers the page doesn't have).
 */
const READ_CARDS = `(max) => {
  const main = document.querySelector("main") || document.body;
  const id = (a) => a.href.split(/[?#]/)[0].replace(/\\/+$/, "/");
  const card = (a) => {
    let el = a;
    for (let i = 0; i < 14 && el.parentElement && el.parentElement !== main; i++) {
      const up = el.parentElement;
      const ids = new Set([...up.querySelectorAll('a[href*="/in/"]')].map(id));
      if (ids.size > 1) break;
      el = up;
    }
    return el;
  };
  const seen = new Set();
  const out = [];
  for (const a of main.querySelectorAll('a[href*="/in/"]')) {
    const url = id(a);
    if (!/\\/in\\/[^/]+\\/$/.test(url) || seen.has(url)) continue;
    seen.add(url);
    const text = card(a).innerText.split("\\n").map((l) => l.trim()).filter(Boolean).join("\\n");
    out.push({ url, text: text.slice(0, 600) });
    if (out.length >= max) break;
  }
  return out;
}`;

/** The person cards on the page (see {@link READ_CARDS}). */
const readCards = (page: Page, max: number) => page.evaluate(`(${READ_CARDS})(${Number(max)})`) as Promise<PersonCard[]>;

/** Waits for a page's results (profile links) for up to `ms`; false when none came. */
async function profilesShown(page: Page, ms: number): Promise<boolean> {
  return page.locator('main a[href*="/in/"]').first().waitFor({ state: "attached", timeout: ms }).then(() => true, () => false);
}

/**
 * Searches LinkedIn for people (one page of results) and reads their cards.
 *
 * @returns The cards, or why it stopped (a check, or signed out).
 */
export async function searchPeople(page: Page, keywords: string, max = 10, pace: Pace = HUMAN): Promise<{ people: PersonCard[]; blocked: "check" | "signed_out" | null }> {
  await page.goto(peopleSearchUrl(keywords), { waitUntil: "domcontentloaded" });
  await pause(page, pace);
  const blocked = await linkedinBlocked(page);
  if (blocked) return { people: [], blocked };
  if (!(await profilesShown(page, 15_000))) return { people: [], blocked: await linkedinBlocked(page) };
  // The cards fill in a moment after the first link.
  await page.waitForTimeout(1500);
  const people = await readCards(page, max);
  return { people, blocked: null };
}

/** Your connections' profiles, newest first (LinkedIn's connections page, as far as it shows on load). */
export async function readConnections(page: Page, pace: Pace = HUMAN): Promise<{ urls: string[]; blocked: "check" | "signed_out" | null }> {
  await page.goto("https://www.linkedin.com/mynetwork/invite-connect/connections/", { waitUntil: "domcontentloaded" });
  await pause(page, pace);
  const blocked = await linkedinBlocked(page);
  if (blocked) return { urls: [], blocked };
  if (!(await profilesShown(page, 15_000))) return { urls: [], blocked: await linkedinBlocked(page) };
  await page.waitForTimeout(1500);
  const cards = await readCards(page, 80);
  return { urls: cards.map((c) => c.url), blocked: null };
}

/** The first of these that shows, or null. */
async function firstVisible(...candidates: Locator[]): Promise<Locator | null> {
  for (const c of candidates) {
    const n = await c.count().catch(() => 0);
    for (let i = 0; i < n; i++) if (await c.nth(i).isVisible().catch(() => false)) return c.nth(i);
  }
  return null;
}

const CONNECT = /^invite .+ to connect$/i;
const PENDING = /^pending\b/i;
const NOTES_OUT = /personali[sz]ed invitations?|unlimited personali[sz]ed|premium/i;

/** The profile's Connect (on the profile, or in its More menu), or why there's none. */
async function findConnect(page: Page): Promise<Locator | "pending" | "connected" | null> {
  const main = page.locator("main");
  const connect = () => firstVisible(main.getByRole("link", { name: CONNECT }), main.getByRole("button", { name: CONNECT }));
  let found = await connect();
  if (found) return found;
  if (await firstVisible(main.getByRole("button", { name: PENDING }), main.getByRole("link", { name: PENDING }))) return "pending";
  // Connected already: a 1st-degree profile has Message and no Connect.
  const text = (await main.innerText().catch(() => "")).slice(0, 3000);
  if (/·\s*1st\b/.test(text)) return "connected";
  // Behind More (when Follow or Message is the main button).
  const more = await firstVisible(main.getByRole("button", { name: /^more( actions)?$/i }));
  if (more) {
    await more.click();
    await page.waitForTimeout(600);
    found = await firstVisible(page.getByRole("menuitem", { name: CONNECT }), page.getByRole("button", { name: CONNECT }), page.getByRole("link", { name: CONNECT }), page.locator('[role="menu"] [aria-label]').filter({ hasText: /^\s*connect\s*$/i }));
    if (found) return found;
    const pendingInMenu = await firstVisible(page.getByRole("menuitem", { name: PENDING }), page.getByRole("button", { name: PENDING }));
    await page.keyboard.press("Escape").catch(() => undefined);
    if (pendingInMenu) return "pending";
  }
  return null;
}

/** LinkedIn's invitation dialog. */
const dialog = (page: Page) => page.locator('[role="dialog"]:visible, [role="alertdialog"]:visible').last();

/** What filling in a connection request came to. */
export type RequestStart =
  | { kind: "filled"; withNote: boolean; notesOut: boolean }
  | { kind: "pending" }
  | { kind: "connected" }
  | { kind: "no_connect" }
  | { kind: "blocked"; why: "check" | "signed_out" };

/**
 * Opens someone's profile and fills in a connection request: Connect, then your note when you give one (or, when
 * LinkedIn says you've no notes left, the request without one). Stops before Send.
 */
export async function startRequest(page: Page, profile: string, note: string | null, pace: Pace = HUMAN): Promise<RequestStart> {
  await page.goto(profile, { waitUntil: "domcontentloaded" });
  await pause(page, pace);
  const blocked = await linkedinBlocked(page);
  if (blocked) return { kind: "blocked", why: blocked };
  await page.locator("main").first().waitFor({ timeout: 15_000 }).catch(() => undefined);
  await page.waitForTimeout(1500);
  const connect = await findConnect(page);
  if (connect === "pending" || connect === "connected") return { kind: connect };
  if (!connect) return { kind: "no_connect" };
  await connect.click();
  const box = dialog(page);
  if (!(await box.waitFor({ timeout: 10_000 }).then(() => true, () => false))) return { kind: "no_connect" };
  await pause(page, pace);
  if (!note) return { kind: "filled", withNote: false, notesOut: false };
  const addNote = await firstVisible(box.getByRole("button", { name: /add a note/i }));
  if (!addNote) {
    // Straight to a note box (some versions), or no note offered at all.
    const area = await firstVisible(box.locator("textarea"));
    if (!area) return { kind: "filled", withNote: false, notesOut: false };
    await typeInto(area, note, pace);
    return { kind: "filled", withNote: true, notesOut: false };
  }
  await addNote.click();
  await page.waitForTimeout(800);
  const area = await firstVisible(dialog(page).locator("textarea"));
  if (area) {
    await typeInto(area, note, pace);
    return { kind: "filled", withNote: true, notesOut: false };
  }
  // No notes left this month: LinkedIn offers Premium instead. Back to the request without a note.
  const outOfNotes = NOTES_OUT.test(await dialog(page).innerText().catch(() => ""));
  await page.keyboard.press("Escape").catch(() => undefined);
  await page.waitForTimeout(600);
  const again = await findConnect(page);
  if (again && typeof again !== "string") {
    await again.click();
    await dialog(page).waitFor({ timeout: 10_000 }).catch(() => undefined);
  }
  return { kind: "filled", withNote: false, notesOut: outOfNotes };
}

/** The Send on a filled-in request: with a note, or without one. */
const requestSend = (page: Page) => {
  const box = dialog(page);
  return firstVisible(box.getByRole("button", { name: /^send( invitation| now)?$/i }), box.getByRole("button", { name: /send without a note/i }));
};

/** Where a filled-in request is: still open for Send, sent (Pending shows), dismissed, or its tab closed. */
export async function requestState(page: Page): Promise<"open" | "sent" | "dismissed" | "closed"> {
  if (page.isClosed()) return "closed";
  if (await requestSend(page).catch(() => null)) return "open";
  const main = page.locator("main");
  const pending = await firstVisible(main.getByRole("button", { name: PENDING }), main.getByRole("link", { name: PENDING })).catch(() => null);
  if (pending) return "sent";
  // LinkedIn's "Invitation sent" toast, before the profile updates.
  if (await page.getByText(/invitation sent/i).first().isVisible().catch(() => false)) return "sent";
  return "dismissed";
}

/** Presses Send on a filled-in request (asked from the app); false when there's no Send to press. */
export async function pressSendRequest(page: Page): Promise<boolean> {
  const send = await requestSend(page);
  if (!send) return false;
  await send.click();
  await page.waitForTimeout(1500);
  return true;
}

/** The message box LinkedIn opens on a profile. */
const messageBox = (page: Page) => page.locator('[contenteditable="true"][role="textbox"]:visible, .msg-form__contenteditable:visible').last();
const messageSend = (page: Page) =>
  firstVisible(page.locator("button.msg-form__send-button"), page.locator(".msg-form, .msg-overlay-conversation-bubble").getByRole("button", { name: /^send$/i }));

/** What filling in a message came to. */
export type MessageStart = { kind: "filled" } | { kind: "no_message" } | { kind: "blocked"; why: "check" | "signed_out" };

/** Opens someone's profile and types your message into a new message to them. Stops before Send. */
export async function startMessage(page: Page, profile: string, text: string, pace: Pace = HUMAN): Promise<MessageStart> {
  await page.goto(profile, { waitUntil: "domcontentloaded" });
  await pause(page, pace);
  const blocked = await linkedinBlocked(page);
  if (blocked) return { kind: "blocked", why: blocked };
  await page.locator("main").first().waitFor({ timeout: 15_000 }).catch(() => undefined);
  await page.waitForTimeout(1500);
  const main = page.locator("main");
  const button = await firstVisible(main.getByRole("button", { name: /^message\b/i }), main.getByRole("link", { name: /^message\b/i }));
  if (!button) return { kind: "no_message" };
  await button.click();
  const box = messageBox(page);
  if (!(await box.waitFor({ timeout: 10_000 }).then(() => true, () => false))) return { kind: "no_message" };
  await pause(page, pace);
  await box.click();
  for (const [i, line] of text.split("\n").entries()) {
    if (i > 0) await page.keyboard.press("Shift+Enter");
    await page.keyboard.type(line, { delay: pace.keyMs[0] });
  }
  return { kind: "filled" };
}

/** Where a filled-in message is: still open with your text, sent (the box emptied), dismissed, or its tab closed. */
export async function messageState(page: Page): Promise<"open" | "sent" | "dismissed" | "closed"> {
  if (page.isClosed()) return "closed";
  const box = messageBox(page);
  if (!(await box.isVisible().catch(() => false))) return "dismissed";
  const text = (await box.innerText().catch(() => "")).trim();
  return text ? "open" : "sent";
}

/** Presses Send on a filled-in message (asked from the app); false when there's no Send to press. */
export async function pressSendMessage(page: Page): Promise<boolean> {
  const send = await messageSend(page);
  if (!send) return false;
  await send.click();
  await page.waitForTimeout(1500);
  return true;
}
