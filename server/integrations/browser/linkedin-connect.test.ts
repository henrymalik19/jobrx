// LinkedIn outreach against fixture pages built like LinkedIn's (a people search, a profile with Connect or
// Message, the invitation dialog), served for linkedin.com addresses in headless Chrome. Skipped where Chrome
// isn't installed (never in CI: see test-chrome.ts).
import type { Browser, Page } from "playwright-core";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { INSTANT } from "./human";
import { messageState, peopleSearchUrl, pressSendMessage, pressSendRequest, readConnections, requestState, searchPeople, startMessage, startRequest } from "./linkedin-connect";
import { testChrome } from "./test-chrome";

const browser: Browser | null = await testChrome();
let page: Page;
afterAll(async () => browser?.close());

// Search results as LinkedIn shows them now: cards are divs (no list items), each with one profile.
const SEARCH = `<html><body><nav><a href="https://www.linkedin.com/in/me/">Me</a></nav><main><div>
  <div><div><a href="https://www.linkedin.com/in/dana-lee/?miniProfileUrn=x">Dana Lee</a></div><div>• 2nd</div>
    <div>Technical Recruiter | Acme</div><div>Atlanta, GA</div><a aria-label="Invite Dana Lee to connect" href="#">Connect</a>
    <div>Recruiter at Acme since January 2025.</div></div>
  <div><div><a href="https://www.linkedin.com/in/sam-ortiz/">Sam Ortiz</a></div><div>• 3rd+</div>
    <div>Engineering Manager @ Acme</div><button aria-label="Send a message to Sam Ortiz">Message</button></div>
</div></main></body></html>`;

// A profile: Connect on the page (or behind More), the invitation dialog, and Pending once sent.
const profile = (opts: { connectInMore?: boolean; notesOut?: boolean; connected?: boolean } = {}) => `<html><body><main>
<h1>Dana Lee</h1><div class="degree">${opts.connected ? "· 1st" : "· 2nd"}</div>
<div id="actions">
  ${opts.connected ? `<button aria-label="Message Dana" id="message">Message</button>` : opts.connectInMore ? `<button>Follow</button>` : `<a aria-label="Invite Dana Lee to connect" href="#" id="connect">Connect</a>`}
  <button aria-label="More" id="more">More</button>
</div>
<div role="menu" id="menu" hidden><div role="menuitem" aria-label="Invite Dana Lee to connect" id="menu-connect">Connect</div></div>
</main>
<div role="dialog" id="invite" hidden>
  <p id="ask">Add a note to your invitation?</p>
  <button id="add">Add a note</button><button id="without">Send without a note</button>
  <div id="note" hidden><textarea name="message"></textarea><button id="send">Send</button></div>
  <div id="upsell" hidden>Unlimited personalized invitations with Premium</div>
</div>
<div class="msg-overlay-conversation-bubble" id="chat" hidden><div class="msg-form"><div contenteditable="true" role="textbox" id="box"></div><button class="msg-form__send-button" id="chat-send">Send</button></div></div>
<script>
  const $ = (id) => document.getElementById(id);
  const open = (e) => { e && e.preventDefault(); $("menu").hidden = true; $("invite").hidden = false; };
  const sent = () => { $("invite").hidden = true; $("actions").innerHTML = '<button aria-label="Pending, click to withdraw invitation sent to Dana Lee">Pending</button>'; };
  $("connect") && $("connect").addEventListener("click", open);
  $("menu-connect").addEventListener("click", open);
  $("more").addEventListener("click", () => { $("menu").hidden = false; });
  $("add").addEventListener("click", () => {
    $("add").hidden = true; $("ask").hidden = true;
    if (${!!opts.notesOut}) { $("upsell").hidden = false; $("without").hidden = true; } else $("note").hidden = false;
  });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") { $("invite").hidden = true; $("menu").hidden = true; $("upsell").hidden = true; $("add").hidden = false; $("ask").hidden = false; $("without").hidden = false; } });
  $("without").addEventListener("click", sent);
  $("send").addEventListener("click", sent);
  $("message") && $("message").addEventListener("click", () => { $("chat").hidden = false; });
  $("chat-send").addEventListener("click", () => { $("box").textContent = ""; });
</script></body></html>`;

/** Serves `html` for every linkedin.com address. */
async function serve(html: string) {
  await page.unrouteAll({ behavior: "ignoreErrors" });
  await page.route("https://www.linkedin.com/**", (route) => route.fulfill({ status: 200, contentType: "text/html", body: html }));
}

beforeEach(async () => {
  if (!browser) return;
  await page?.close().catch(() => undefined);
  page = await browser.newPage();
});

describe("peopleSearchUrl", () => {
  it("names the origin LinkedIn's own search uses (without one it answers 404)", () => {
    const url = new URL(peopleSearchUrl("Acme recruiter"));
    expect(url.pathname).toBe("/search/results/people/");
    expect(Object.fromEntries(url.searchParams)).toEqual({ keywords: "Acme recruiter", origin: "SWITCH_SEARCH_VERTICAL" });
  });
});

describe.skipIf(!browser)("LinkedIn outreach in Chrome", { timeout: 30_000 }, () => {
  it("reads each person's card from a people search, once, without your own profile", async () => {
    await serve(SEARCH);
    const res = await searchPeople(page, "Acme recruiter", 10, INSTANT);
    expect(res.blocked).toBeNull();
    expect(res.people.map((p) => p.url)).toEqual(["https://www.linkedin.com/in/dana-lee/", "https://www.linkedin.com/in/sam-ortiz/"]);
    expect(res.people[0].text).toContain("Technical Recruiter | Acme");
    expect(res.people[0].text).not.toContain("Sam Ortiz");
  });

  it("reads your connections' profiles", async () => {
    await serve(SEARCH);
    expect((await readConnections(page, INSTANT)).urls).toHaveLength(2);
  });

  it("fills in a request with your note and stops before Send; Send from the app sends it", async () => {
    await serve(profile());
    const res = await startRequest(page, "https://www.linkedin.com/in/dana-lee/", "Hi Dana, I just applied.", INSTANT);
    expect(res).toEqual({ kind: "filled", withNote: true, notesOut: false });
    expect(await page.locator("textarea").inputValue()).toBe("Hi Dana, I just applied.");
    expect(await requestState(page)).toBe("open");
    expect(await pressSendRequest(page)).toBe(true);
    expect(await requestState(page)).toBe("sent");
  });

  it("finds Connect behind More, and fills in a request without a note when there's none", async () => {
    await serve(profile({ connectInMore: true }));
    expect(await startRequest(page, "https://www.linkedin.com/in/dana-lee/", null, INSTANT)).toEqual({ kind: "filled", withNote: false, notesOut: false });
    expect(await requestState(page)).toBe("open");
    // You press Send without a note in Chrome yourself.
    await page.locator("#without").click();
    expect(await requestState(page)).toBe("sent");
  });

  it("goes without a note when LinkedIn says you've none left this month", async () => {
    await serve(profile({ notesOut: true }));
    expect(await startRequest(page, "https://www.linkedin.com/in/dana-lee/", "Hi Dana", INSTANT)).toEqual({ kind: "filled", withNote: false, notesOut: true });
    expect(await page.locator("#without").isVisible()).toBe(true);
  });

  it("sees a request dismissed without sending", async () => {
    await serve(profile());
    await startRequest(page, "https://www.linkedin.com/in/dana-lee/", null, INSTANT);
    await page.keyboard.press("Escape");
    expect(await requestState(page)).toBe("dismissed");
  });

  it("says you're connected already rather than looking for Connect", async () => {
    await serve(profile({ connected: true }));
    expect(await startRequest(page, "https://www.linkedin.com/in/dana-lee/", "Hi", INSTANT)).toEqual({ kind: "connected" });
  });

  it("types a message for someone you're connected with, and sees it sent", async () => {
    await serve(profile({ connected: true }));
    expect(await startMessage(page, "https://www.linkedin.com/in/dana-lee/", "Thanks for connecting, Dana.\nHappy to share more.", INSTANT)).toEqual({ kind: "filled" });
    expect(await page.locator("#box").innerText()).toContain("Thanks for connecting, Dana.");
    expect(await messageState(page)).toBe("open");
    expect(await pressSendMessage(page)).toBe(true);
    expect(await messageState(page)).toBe("sent");
  });

  it("has no message to fill in for someone you're not connected with", async () => {
    await serve(profile());
    expect(await startMessage(page, "https://www.linkedin.com/in/dana-lee/", "Hi", INSTANT)).toEqual({ kind: "no_message" });
  });
});
