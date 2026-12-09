// Fills a Paraform role's application (paraform.com/lists/<list>/role/<role>) in a real Chrome tab. A role on a
// recruiter's list has an Interested button; pressing it (or Update answers, once you have) opens the
// application in a dialog: the resume (a PDF upload), then each written question as a rich-text box under its
// question. A question's box is found by its question's text, typed into like a person would, and read back
// afterwards; anything that didn't take reports false. Update sends it; the page then counts every part done.
import type { Locator, Page } from "playwright-core";
import type { FormDriver } from "@/server/modules/apply/apply.service";
import { sameText, type FillStep } from "@/server/modules/apply/fill-plan";
import { HUMAN, pause, typeInto, type Pace } from "./human";
import { clickSubmit } from "./submit";

const norm = (s: string) => s.replace(/\s+/g, " ").replace(/[*✱]\s*$/, "").trim().toLowerCase();
/** The page's count of the application's parts done ("5/5 completed"), all of them. */
const ALL_DONE = /\b(\d+)\s*\/\s*(\d+)\s+completed\b/i;
/** A role that stopped taking candidates. */
const CLOSED = /\b(no longer (accepting|hiring|available)|role (is |has been )?(closed|filled|paused))\b/i;

/**
 * A FormDriver for one Paraform tab.
 *
 * @param formTimeoutMs - How long to wait for the role's page and its application dialog.
 * @param pace - How fast to type and move between fields (a person's pace unless a test says otherwise).
 */
export function paraformDriver(page: Page, formTimeoutMs = 20_000, pace: Pace = HUMAN): FormDriver {
  const dialog = page.getByRole("dialog").filter({ hasText: /application questions/i });
  // Opens the application: Interested the first time, Update answers after.
  const opener = page.getByRole("button", { name: /^(interested|update answers|complete application|finish application)$/i });

  /** A question's rich-text box: the editable box under the label that reads like the question. */
  async function editorFor(label: string): Promise<Locator | null> {
    const wanted = norm(label);
    const labels = dialog.locator("label");
    for (let i = 0; i < (await labels.count()); i++) {
      const text = norm((await labels.nth(i).textContent()) ?? "");
      if (!text || !(text === wanted || text.startsWith(wanted) || wanted.startsWith(text))) continue;
      // The label and its box share a parent a level or two up.
      for (const up of ["xpath=..", "xpath=../.."]) {
        const editor = labels.nth(i).locator(up).locator("[contenteditable=true]").first();
        if ((await editor.count()) > 0) return editor;
      }
    }
    return null;
  }

  /** Attaches the resume and waits for its name to show (or the input to hold it). */
  async function attach(filePath: string): Promise<boolean> {
    const input = dialog.locator("input[type=file]").first();
    if ((await input.count()) === 0) return false;
    await input.setInputFiles(filePath);
    const name = filePath.split(/[\\/]/).pop() ?? "";
    if (await dialog.getByText(name, { exact: false }).first().waitFor({ timeout: 8000 }).then(() => true, () => false)) return true;
    return input.evaluate((el) => ((el as HTMLInputElement).files?.length ?? 0) > 0).catch(() => false);
  }

  return {
    async open(url) {
      await page.goto(url, { waitUntil: "domcontentloaded" });
      const ready = await Promise.race([
        opener.first().waitFor({ timeout: formTimeoutMs }).then(() => "button" as const),
        dialog.waitFor({ timeout: formTimeoutMs }).then(() => "dialog" as const),
      ]).catch(() => null);
      if (!ready) {
        const text = await page.locator("body").innerText().catch(() => "");
        return CLOSED.test(text) ? "closed" : "no_form";
      }
      if (!(await dialog.isVisible().catch(() => false))) await opener.first().click();
      return (await dialog.waitFor({ timeout: formTimeoutMs }).then(() => true, () => false)) ? "ok" : "no_form";
    },

    async fill(step: FillStep, resumePath: string) {
      if (!(await dialog.isVisible().catch(() => false))) return false;
      await pause(page, pace);
      if (step.kind === "resume") return attach(resumePath);
      if (step.kind !== "text") return false;
      const editor = await editorFor(step.label);
      if (!editor) return false;
      await typeInto(editor, step.value, pace);
      return sameText(await editor.innerText().catch(() => ""), step.value);
    },

    async has(fieldName) {
      return fieldName === "resume" ? (await dialog.locator("input[type=file]").count()) > 0 : false;
    },

    async values(steps) {
      const out: Record<string, string> = {};
      for (const s of steps) {
        if (s.kind !== "text") continue;
        const editor = await editorFor(s.label);
        if (editor) out[s.fieldName] = (await editor.innerText().catch(() => "")).trim();
      }
      return out;
    },

    async challenge() {
      const frames = page.locator('iframe[src*="recaptcha"][src*="bframe"], iframe[src*="hcaptcha"], iframe[src*="challenges.cloudflare"]');
      for (const frame of await frames.all()) {
        const rect = await frame.boundingBox().catch(() => null);
        if (rect && rect.height > 100 && (await frame.isVisible())) return true;
      }
      return false;
    },

    // Paraform doesn't ask for an emailed code.
    async emailCode() {
      return false;
    },

    async enterEmailCode() {
      return false;
    },

    async confirmation() {
      if (page.isClosed()) return null;
      // Still open: not sent yet.
      if (await dialog.isVisible().catch(() => false)) return null;
      const text = await page.locator("body").innerText().catch(() => "");
      const done = ALL_DONE.exec(text);
      return done && done[1] === done[2] ? done[0] : null;
    },

    async discard() {
      const cancel = dialog.getByRole("button", { name: /^cancel$/i });
      if ((await cancel.count()) === 0) return false;
      await cancel.click();
      return dialog.waitFor({ state: "hidden", timeout: 5000 }).then(() => true, () => false);
    },

    async submit() {
      await clickSubmit(dialog.getByRole("button", { name: /^(update|submit)$/i }));
    },

    async screenshot() {
      return new Uint8Array(await page.screenshot({ fullPage: true }));
    },

    async focus() {
      await page.bringToFront();
    },

    closed: () => page.isClosed(),
  };
}
