// The LinkedIn driver against a fixture page built like the live Easy Apply form, in headless Chrome.
// Skipped where Chrome isn't installed (never in CI: see test-chrome.ts).
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Browser, Page } from "playwright-core";
import { testChrome } from "./test-chrome";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { INSTANT } from "./human";
import { fieldKey, linkedinDriver } from "./linkedin-driver";

const FIXTURE = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), "linkedin-fixture.html")).href;
const browser: Browser | null = await testChrome();
let page: Page;
const resume = path.join(tmpdir(), "Ada Lovelace Resume.pdf");

beforeAll(async () => {
  if (!browser) return;
  await writeFile(resume, "%PDF-1.4");
  page = await browser.newPage();
});
afterAll(async () => browser?.close());

describe("fieldKey", () => {
  it("keys a field by its question, without the required mark", () => {
    expect(fieldKey("How many years of work experience do you have with TypeScript?*")).toBe("q:how many years of work experience do you have with typescript?");
  });
});

// Real Chrome: a step that takes a second alone can take several while the machine is busy.
describe.skipIf(!browser)("linkedinDriver", { timeout: 30_000 }, () => {
  it("goes through the pages, uploads the resume, answers the questions and stops at Review", async () => {
    const driver = linkedinDriver(page, INSTANT);
    expect(await driver.open(FIXTURE)).toBe("ok");
    // Contact info is filled already (LinkedIn keeps it): nothing open.
    expect(await driver.openFields!([])).toEqual([]);
    expect(await driver.nextPage!(resume)).toBe("next");
    // The resume page: the tailored resume is uploaded before moving on.
    expect(await driver.nextPage!(resume)).toBe("next");

    const open = await driver.openFields!([]);
    expect(open.map((f) => [f.key, f.kind, f.options])).toEqual([
      ["q:are you legally authorized to work in the united states?", "select", ["Yes", "No"]],
      ["q:how many years of work experience do you have with typescript?", "text", []],
      // LinkedIn's current choices (aria-label the question, text beside each): one question, Yes and No.
      ["q:proven experience designing, developing, and maintaining backend software in production environments;", "select", ["Yes", "No"]],
    ]);
    // Without answers it won't move on.
    expect(await driver.nextPage!(resume)).toBe("stuck");
    expect(await driver.fill({ kind: "select", fieldName: open[0].key, label: open[0].label, required: true, value: ["Yes"] }, resume)).toBe(true);
    expect(await driver.fill({ kind: "text", fieldName: open[1].key, label: open[1].label, required: true, value: "8" }, resume)).toBe(true);
    expect(await driver.fill({ kind: "select", fieldName: open[2].key, label: open[2].label, required: true, value: ["No"] }, resume)).toBe(true);
    expect(await driver.values([{ kind: "select", fieldName: open[2].key, label: "", required: true, value: [] }])).toEqual({ [open[2].key]: "No" });
    // A field that isn't on the page: couldn't fill, not an error.
    expect(await driver.fill({ kind: "select", fieldName: "q:no such question", label: "", required: true, value: ["Yes"] }, resume)).toBe(false);
    expect(await driver.values([{ kind: "select", fieldName: open[0].key, label: "", required: true, value: ["Yes"] }])).toEqual({ [open[0].key]: "Yes" });
    expect(await driver.nextPage!(resume)).toBe("review");

    expect(await driver.confirmation()).toBeNull();
    await driver.submit();
    expect(await driver.confirmation()).toMatch(/your application was sent to acme/i);
    expect(await driver.challenge()).toBe(false);
  }, 30_000);

  it("reads every question with what it shows, and discards the form unsent", async () => {
    const driver = linkedinDriver(page, INSTANT);
    expect(await driver.open(FIXTURE)).toBe("ok");
    expect(await driver.pageQuestions!()).toEqual([
      { key: "q:email address", label: "Email address", kind: "select", options: ["ada@example.test"], value: ["ada@example.test"], required: true },
      { key: "q:mobile phone number", label: "Mobile phone number", kind: "text", options: [], value: ["7045550100"], required: true },
    ]);
    await driver.nextPage!(resume);
    await driver.nextPage!(resume);
    const shown = await driver.pageQuestions!();
    expect(shown.map((q) => [q.key, q.value])).toEqual([
      ["q:are you legally authorized to work in the united states?", []],
      ["q:how many years of work experience do you have with typescript?", []],
      ["q:how many years of work experience do you have with python?", ["3"]],
      ["q:proven experience designing, developing, and maintaining backend software in production environments;", []],
      // Its question is the first line around the group; LinkedIn had already picked one.
      ["q:gender", ["I don't wish to answer"]],
    ]);
    expect(shown.at(-1)).toMatchObject({ options: ["Male", "Female", "I don't wish to answer"], required: false });
    expect(await driver.discard!()).toBe(true);
    expect(await page.locator('[data-testid="dialog-content"]').count()).toBe(0);
    expect(await driver.confirmation()).toBeNull();
  }, 30_000);

  it("waits for each page to load while LinkedIn shows only a spinner", async () => {
    const driver = linkedinDriver(page, INSTANT);
    expect(await driver.open(`${FIXTURE}?slow`)).toBe("ok");
    expect(await driver.pageQuestions!()).toHaveLength(2);
    expect(await driver.nextPage!(resume)).toBe("next");
    expect(await driver.nextPage!(resume)).toBe("next");
    expect(await driver.pageQuestions!()).toHaveLength(5);
  }, 30_000);

  it("works in the form while LinkedIn shows another dialog before it", async () => {
    const driver = linkedinDriver(page, INSTANT);
    expect(await driver.open(FIXTURE)).toBe("ok");
    // A Premium offer, earlier on the page than the form.
    await page.evaluate(() =>
      document.body.insertAdjacentHTML("afterbegin", '<div role="dialog"><h2>Get hired faster with Premium</h2><button type="button" aria-label="Dismiss">x</button></div>'),
    );
    expect(await driver.pageQuestions!()).toHaveLength(2);
    expect(await driver.nextPage!(resume)).toBe("next");
    expect(await driver.discard!()).toBe(true);
  }, 30_000);

  it("fills a box named only by its aria-label, with no id", async () => {
    const driver = linkedinDriver(page, INSTANT);
    expect(await driver.open(FIXTURE)).toBe("ok");
    await page.evaluate(() =>
      document.querySelector('[data-testid="dialog-content"]')!.insertAdjacentHTML("beforeend", '<input type="text" aria-label="LinkedIn*" required>'),
    );
    const open = await driver.openFields!([]);
    expect(open.map((f) => f.key)).toEqual(["q:linkedin"]);
    const url = "https://www.linkedin.com/in/ada-lovelace/";
    expect(await driver.fill({ kind: "text", fieldName: "q:linkedin", label: "LinkedIn", required: true, value: url }, resume)).toBe(true);
    expect(await driver.values([{ kind: "text", fieldName: "q:linkedin", label: "", required: true, value: "" }])).toEqual({ "q:linkedin": url });
    expect(await driver.discard!()).toBe(true);
  }, 30_000);

  it("tells a closed posting from a page with no form for another reason", async () => {
    const driver = linkedinDriver(page, INSTANT);
    // Data URLs stand in for the job pages: LinkedIn shows the note in place of Easy Apply.
    expect(await driver.open("data:text/html,<main><h2>Acme</h2><p>No longer accepting applications</p></main>")).toBe("closed");
    // Already applied: no Easy Apply, but the posting isn't closed.
    expect(await driver.open("data:text/html,<main><h2>Acme</h2><p>Applied 2 days ago</p></main>")).toBe("no_form");
  }, 45_000);
});
