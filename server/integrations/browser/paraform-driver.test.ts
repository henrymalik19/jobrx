// The Paraform driver against a fixture page built like a role on a recruiter's list, in headless Chrome.
// Skipped where Chrome isn't installed (never in CI: see test-chrome.ts).
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Browser, Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FillStep } from "@/server/modules/apply/fill-plan";
import { INSTANT } from "./human";
import { paraformDriver } from "./paraform-driver";
import { testChrome } from "./test-chrome";

const FIXTURE = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), "paraform-fixture.html")).href;
const browser: Browser | null = await testChrome();
let page: Page;
const resume = path.join(tmpdir(), "Ada Lovelace Resume.pdf");

beforeAll(async () => {
  if (!browser) return;
  await writeFile(resume, "%PDF-1.4");
  page = await browser.newPage();
});
afterAll(async () => browser?.close());

const text = (fieldName: string, label: string, value: string): FillStep => ({ kind: "text", fieldName, label, required: true, value });

// Real Chrome: a step that takes a second alone can take several while the machine is busy.
describe.skipIf(!browser)("paraformDriver", { timeout: 30_000 }, () => {
  it("presses Interested, attaches the resume, writes each answer under its question, and sees it sent", async () => {
    const driver = paraformDriver(page, 5000, INSTANT);
    expect(await driver.open(FIXTURE)).toBe("ok");
    expect(await driver.has!("resume")).toBe(true);

    expect(await driver.fill({ kind: "resume", fieldName: "resume", label: "Resume", required: true }, resume)).toBe(true);
    // The question as the role's details give it (no required mark), matched to the label on the page.
    const owned = text("q1", "Tell me about the largest product feature or area you’ve owned end to end.", "Jobrx, end to end.\nAll of it.");
    const agents = text("q2", "How do you currently use AI coding agents in your day-to-day work?", "Daily.");
    const citizen = text("q3", "Are you a US citizen currently living in the continental US?", "Yes");
    for (const s of [owned, agents, citizen]) expect(await driver.fill(s, resume)).toBe(true);
    // A question this role doesn't ask: couldn't fill, not an error.
    expect(await driver.fill(text("q9", "What's your favorite color?", "Blue"), resume)).toBe(false);
    expect(await driver.values([agents, citizen])).toEqual({ q2: "Daily.", q3: "Yes" });

    // Not sent while the dialog is open.
    expect(await driver.confirmation()).toBeNull();
    await driver.submit();
    expect(await driver.confirmation()).toBe("4/4 completed");
  });

  it("calls a page with no application on it formless", async () => {
    await page.setContent("<main><h1>Curated roles</h1></main>");
    const driver = paraformDriver(page, 500, INSTANT);
    expect(await driver.open("about:blank")).toBe("no_form");
  });
});
