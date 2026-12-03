// The Lever driver against a fixture page with the live form's structure, in headless Chrome,
// including Lever's habit of overwriting fields from an uploaded resume. Skipped without Chrome (CI).
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Browser, Page } from "playwright-core";
import { testChrome } from "./test-chrome";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FillStep } from "@/server/modules/apply/fill-plan";
import { leverDriver } from "./lever-driver";
import { INSTANT } from "./human";

const FIXTURE = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), "lever-fixture.html")).href;
const browser: Browser | null = await testChrome();
let page: Page;
const resume = path.join(tmpdir(), "lever-test-resume.pdf");

beforeAll(async () => {
  if (!browser) return;
  await writeFile(resume, "%PDF-1.4");
  page = await browser.newPage();
});
afterAll(async () => browser?.close());

const step = (s: Partial<FillStep> & Pick<FillStep, "kind" | "fieldName">): FillStep => ({ label: s.fieldName, required: true, ...s }) as FillStep;

// Real Chrome: a step that takes a second alone can take several while the machine is busy.
describe.skipIf(!browser)("leverDriver", { timeout: 30_000 }, () => {
  it("waits out the resume's autofill, then fills every field over it", async () => {
    const driver = leverDriver(page, 15_000, 45_000, INSTANT);
    expect(await driver.open(FIXTURE)).toBe("ok");
    const steps: FillStep[] = [
      step({ kind: "resume", fieldName: "resume" }),
      step({ kind: "text", fieldName: "name", value: "Ada Lovelace" }),
      step({ kind: "text", fieldName: "email", value: "ada@example.test" }),
      step({ kind: "text", fieldName: "location", value: "Atlanta, GA" }),
      step({ kind: "text", fieldName: "org", value: "Analytical Engines" }),
      step({ kind: "select", fieldName: "cards[c1][field0]", value: ["Company website"] }),
      step({ kind: "select", fieldName: "cards[c1][field1]", value: ["Yes"] }),
      step({ kind: "select", fieldName: "cards[c2][field0]", value: ["English", "Spanish"] }),
      step({ kind: "text", fieldName: "cards[c2][field1]", value: "Because." }),
    ];
    for (const s of steps) expect(await driver.fill(s, resume), s.fieldName).toBe(true);
    // Nothing from the resume's autofill ("Jordan Sample", "Denver") survives.
    await page.waitForTimeout(1000);
    expect(await driver.values(steps)).toEqual({
      name: "Ada Lovelace",
      email: "ada@example.test",
      location: "Atlanta, GA, USA",
      org: "Analytical Engines",
      "cards[c1][field0]": "Company website",
      "cards[c1][field1]": "Yes",
      "cards[c2][field0]": "English, Spanish",
      "cards[c2][field1]": "Because.",
    });
    expect(await page.inputValue('[name="selectedLocation"]')).toContain("Atlanta, GA, USA");
  }, 60_000);

  it("leaves a survey hidden for another region alone, and reports options that aren't there", async () => {
    const driver = leverDriver(page, 15_000, 45_000, INSTANT);
    await driver.open(FIXTURE);
    const survey = "surveysResponses[s1][responses][field0]";
    expect(await driver.has!(survey)).toBe(false);
    expect(await driver.fill(step({ kind: "decline", fieldName: survey }), resume)).toBe(false);
    expect(await page.isChecked(`[name="${survey}"][value="Prefer not to disclose"]`)).toBe(false);
    expect(await driver.fill(step({ kind: "select", fieldName: "cards[c1][field0]", value: ["Billboard"] }), resume)).toBe(false);
    expect(await driver.fill(step({ kind: "text", fieldName: "location", value: "Nowhere, ZZ" }), resume)).toBe(false);
    expect(await driver.has!("name")).toBe(true);
  }, 60_000);

  it("leaves fields the resume already filled correctly as they are", async () => {
    const driver = leverDriver(page, 15_000, 45_000, INSTANT);
    await driver.open(FIXTURE);
    expect(await driver.fill(step({ kind: "resume", fieldName: "resume" }), resume)).toBe(true);
    // Count edits to the fields from here on: a field typed over again fires input events.
    await page.evaluate(() => {
      const w = window as unknown as { edits: string[] };
      w.edits = [];
      for (const n of ["name", "email", "location"]) document.querySelector(`[name="${n}"]`)!.addEventListener("input", () => w.edits.push(n));
    });
    expect(await driver.fill(step({ kind: "text", fieldName: "email", value: "jordan.sample@example.com" }), resume)).toBe(true);
    expect(await driver.fill(step({ kind: "text", fieldName: "location", value: "Denver, CO" }), resume)).toBe(true);
    expect(await driver.fill(step({ kind: "text", fieldName: "name", value: "Ada Lovelace" }), resume)).toBe(true);
    expect(await page.evaluate(() => (window as unknown as { edits: string[] }).edits)).toEqual(expect.not.arrayContaining(["email", "location"]));
    expect(await page.evaluate(() => (window as unknown as { edits: string[] }).edits)).toContain("name");
    expect(await page.inputValue('[name="location"]')).toBe("Denver, CO, USA");
  }, 60_000);

  it("submits and reads the thank-you page", async () => {
    const driver = leverDriver(page, 15_000, 45_000, INSTANT);
    await driver.open(FIXTURE);
    expect(await driver.confirmation()).toBeNull();
    // The required fields, so the browser lets the form submit.
    await page.fill('[name="name"]', "Ada Lovelace");
    await page.fill('[name="email"]', "ada@example.test");
    await page.fill('[name="location"]', "Atlanta, GA, USA");
    await driver.submit();
    await page.waitForSelector("text=Application submitted");
    expect(await driver.confirmation()).toMatch(/Application submitted/);
    expect(await driver.refused?.()).toBeNull();
  }, 30_000);

  it("reads the banner when Lever won't verify a submission", async () => {
    const driver = leverDriver(page, 15_000, 45_000, INSTANT);
    await page.setContent('<div class="application-error">✱ There was an error verifying your application. Please try again.</div><form id="application-form"><input name="email"></form>');
    expect(await driver.refused?.()).toBe("There was an error verifying your application. Please try again.");
    expect(await driver.confirmation()).toBeNull();
  });
});
