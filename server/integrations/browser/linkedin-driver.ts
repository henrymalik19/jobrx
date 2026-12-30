// Fills a LinkedIn Easy Apply form (linkedin.com/jobs/view/<id>/) in the runner's own Chrome, where you
// signed in to LinkedIn yourself. The form is a dialog of pages (contact info, resume, questions, review):
// each page's empty required fields are found and answered, your tailored resume is uploaded, and it moves
// on with Next until the Review page, where it stops for you to click "Submit application" (supervised).
// A form with questions it can't answer is gone through with stand-ins, so every page's questions are seen,
// then closed with Discard: nothing is sent, and the questions are asked in the app.
// LinkedIn's class names are generated, so everything is found by role, label and text. It never tries to
// get past a security check or CAPTCHA: it reports one, and the runner stops LinkedIn work until you've
// dealt with it.
import { SubmitBlocked } from "./submit";
import type { Locator, Page } from "playwright-core";
import type { FormDriver, PageQuestion } from "@/server/modules/apply/apply.service";
import { sameText, type FillStep } from "@/server/modules/apply/fill-plan";
import { HUMAN, pause, typeInto, type Pace } from "./human";

const norm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();
/** A field's key: its question, so what's learned for one form carries over to the next one asking it. */
export const fieldKey = (label: string) => `q:${norm(label).replace(/[*✱]\s*$/, "").trim()}`;

/** The page after submitting ("Your application was sent to Acme"). */
const SENT = /your application was sent|application sent|application submitted/i;
/** LinkedIn's own checks: a security check page, a CAPTCHA, or "verify it's you". */
const CHECK = /security (check|verification)|verify (it'?s you|you'?re (a )?human)|captcha|unusual activity/i;
/** A posting no longer taking applications (LinkedIn shows this in place of Easy Apply). */
const CLOSED = /no longer accepting applications/i;
/** A posting you've already applied to. */
const APPLIED = /applied \d+ \w+ ago|application submitted/i;

// Runs in the page (inside SCAN and FIND): a choice's own text, and the question a radio or checkbox answers.
// LinkedIn groups choices in a radiogroup or fieldset, or (newer forms) only by a shared name. A choice's text
// is its label, else the text beside it; an aria-label every choice in the group shares is the question, not
// the choice (LinkedIn's current forms: each radio's aria-label is the question, its <label> empty, its text
// in a <p> beside it). The question is the group's legend or labelling element, else the first line around
// the group that isn't a choice's text (the question sits just outside the radiogroup).
const CHOICE_HELPERS = `
  const clean = (t) => (t || "").replace(/\\s+/g, " ").replace(/[*✱]\\s*$/, "").trim();
  const peersOf = (e, d) => (e.name ? [...d.querySelectorAll('input[name="' + CSS.escape(e.name) + '"]')] : [e]);
  const sharedAria = (e, d) => {
    const a = clean(e.getAttribute("aria-label"));
    const peers = peersOf(e, d);
    return a && peers.length > 1 && peers.every((p) => clean(p.getAttribute("aria-label")) === a) ? a : "";
  };
  const optionOf = (e, d) => {
    const l = e.id && document.querySelector('label[for="' + CSS.escape(e.id) + '"]');
    if (l && clean(l.textContent)) return clean(l.textContent);
    const own = clean(e.getAttribute("aria-label"));
    if (own && own !== sharedAria(e, d)) return own;
    const peers = peersOf(e, d);
    let c = e;
    for (let i = 0; i < 5 && c.parentElement && c.parentElement !== d; i++) {
      c = c.parentElement;
      if (peers.some((p) => p !== e && c.contains(p))) break;
      if (clean(c.innerText)) return clean(c.innerText);
    }
    return own || e.value;
  };
  const groupBox = (e, d) => {
    const g = e.closest('[role="radiogroup"], fieldset');
    if (g) return g;
    const peers = peersOf(e, d);
    if (peers.length < 2) return null;
    let c = e.parentElement;
    while (c && c !== d && !peers.every((p) => c.contains(p))) c = c.parentElement;
    return c && c !== d ? c : null;
  };
  // The question as written (with its "*" when required), or "" when there's none to find.
  const questionOf = (e, d) => {
    const g = groupBox(e, d);
    const shared = sharedAria(e, d);
    if (!g) {
      const l = e.id && document.querySelector('label[for="' + CSS.escape(e.id) + '"]');
      return ((l && l.textContent) || e.getAttribute("aria-label") || "").replace(/\\s+/g, " ").trim();
    }
    const by = g.getAttribute("aria-labelledby");
    const named = by ? document.getElementById(by) : g.querySelector("legend");
    if (named && clean(named.textContent)) return named.textContent.replace(/\\s+/g, " ").trim();
    const peers = peersOf(e, d);
    const choices = new Set(peers.map((p) => optionOf(p, d)));
    const lineOf = (box) => (box.innerText || "").split("\\n").map((t) => t.replace(/\\s+/g, " ").trim()).find((t) => clean(t) && !choices.has(clean(t)));
    // The group, then the boxes around it that hold no other question's choices.
    let box = g;
    for (let i = 0; i < 4; i++) {
      const line = lineOf(box);
      if (line && (!shared || clean(line) === shared)) return line;
      const up = box.parentElement;
      if (!up || up === d || [...up.querySelectorAll("input[type=radio], input[type=checkbox]")].some((p) => !peers.includes(p))) break;
      box = up;
    }
    if (shared) return shared;
    const before = g.previousElementSibling;
    return ((before && before.textContent) || "").replace(/\\s+/g, " ").trim();
  };
`;

/** How long a page of the form gets to load. */
const PAGE_LOAD_MS = 20_000;
/** How much longer a page that hasn't changed after Next, and shows no errors, gets before it counts as stuck. */
const SLOW_NEXT_MS = 8000;

/** The Easy Apply form's buttons: what tells its dialog from another on the page (a Premium offer, a message). */
const FORM_BUTTON = /^(next|continue|review|submit application)$/i;

/**
 * Runs in the page: the Easy Apply form, as `dialog` finds it: LinkedIn's form box, else a dialog with the
 * form's buttons.
 */
const FORM_DIALOG_JS = `const FORM_DIALOG = () => document.querySelector('[data-testid="dialog-content"]') ||
    [...document.querySelectorAll('[role="dialog"], dialog[open]')].find((d) => [...d.querySelectorAll("button")].some((b) => ${FORM_BUTTON}.test((b.innerText || b.getAttribute("aria-label") || "").trim()))) || null;`;

/** Runs in the page: the radio or checkbox group (by name, else id) whose question is `label` (normalized). */
const FIND = (label: string) => `(() => {
  ${FORM_DIALOG_JS}
  const d = FORM_DIALOG();
  if (!d) return null;
  ${CHOICE_HELPERS}
  for (const e of d.querySelectorAll("input[type=radio], input[type=checkbox]")) {
    if (clean(questionOf(e, d)).toLowerCase() === ${JSON.stringify(label)}) return { name: e.name || null, id: e.id || null, type: e.type, options: peersOf(e, d).map((p) => optionOf(p, d)) };
  }
  return null;
})()`;

/** Runs in the page (needs `d` and the choice helpers): a field's question, as the scan and `field` both read it. */
const ASKED_JS = `const asked = (e) => {
    if (e.type === "radio" || e.type === "checkbox") return questionOf(e, d);
    const l = e.id && document.querySelector('label[for="' + CSS.escape(e.id) + '"]');
    return ((l && l.textContent) || e.getAttribute("aria-label") || e.getAttribute("placeholder") || "").replace(/\\s+/g, " ").trim();
  };`;

/** What `field` marks the box it found with, so it can be found again without an id. */
const MARK = "data-jobrx-field";

/**
 * Runs in the page: marks the visible text box or list whose question is `label` (normalized), read as the scan
 * reads it (its label, else its aria-label, else its placeholder), and returns its tag; null when there's none.
 */
const MARK_FIELD = (label: string) => `(() => {
  ${FORM_DIALOG_JS}
  const d = FORM_DIALOG();
  if (!d) return null;
  ${CHOICE_HELPERS}
  ${ASKED_JS}
  const shown = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  for (const e of document.querySelectorAll("[${MARK}]")) e.removeAttribute("${MARK}");
  for (const e of d.querySelectorAll("input, select, textarea")) {
    const type = (e.getAttribute("type") || "").toLowerCase();
    if (["hidden", "file", "submit", "button", "search", "radio", "checkbox"].includes(type) || !shown(e)) continue;
    if (clean(asked(e)).toLowerCase() !== ${JSON.stringify(label)}) continue;
    e.setAttribute("${MARK}", "");
    return e.tagName;
  }
  return null;
})()`;

// Runs in the page: the dialog's visible questions, with what each shows now and whether it's required.
const SCAN = `(() => {
  ${FORM_DIALOG_JS}
  const d = FORM_DIALOG();
  if (!d) return [];
  ${CHOICE_HELPERS}
  const shown = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  ${ASKED_JS}
  const labelOf = (e) => clean(asked(e));
  // Required: marked on the input, or a "*" after its question.
  const required = (e) => e.required || e.getAttribute("aria-required") === "true" || /[*✱]\\s*$/.test(asked(e));
  const groups = new Map();
  for (const e of d.querySelectorAll("input, select, textarea")) {
    const type = (e.getAttribute("type") || "").toLowerCase();
    if (["hidden", "file", "submit", "button", "search"].includes(type)) continue;
    if (!shown(e) && !(e.type === "radio" || e.type === "checkbox")) continue;
    const label = labelOf(e);
    if (!label) continue;
    const g = groups.get(label) || { label, kind: "text", options: [], value: [], required: false };
    g.required = g.required || required(e);
    if (e.tagName === "SELECT") {
      g.kind = "select";
      g.options = [...e.options].filter((o) => o.value !== "" && !/^select an option$/i.test(o.textContent.trim())).map((o) => clean(o.textContent));
      const picked = e.options[e.selectedIndex];
      g.value = e.value && picked && !/^select an option$/i.test(picked.textContent.trim()) ? [clean(picked.textContent)] : [];
    } else if (type === "radio" || type === "checkbox") {
      g.kind = type === "radio" ? "select" : "multiselect";
      g.options.push(optionOf(e, d));
      if (e.checked) g.value.push(optionOf(e, d));
    } else {
      g.kind = e.tagName === "TEXTAREA" ? "textarea" : e.getAttribute("role") === "combobox" ? "combobox" : "text";
      g.value = e.value.trim() ? [e.value.trim()] : [];
    }
    groups.set(label, g);
  }
  return [...groups.values()].map((g) => ({
    label: g.label, kind: g.kind === "multiselect" && g.options.length === 1 ? "agreement" : g.kind, options: g.options,
    value: g.value, required: g.required,
  }));
})()`;

/** The search results and job pages LinkedIn shows; the job's own page is /jobs/view/<id>/. */
export const jobUrl = (id: string) => `https://www.linkedin.com/jobs/view/${encodeURIComponent(id)}/`;

/**
 * A FormDriver for one LinkedIn tab.
 *
 * @param pace - How fast to type and move between fields (a person's pace unless a test says otherwise).
 */
export function linkedinDriver(page: Page, pace: Pace = HUMAN): FormDriver {
  // The form, not whichever dialog comes first: LinkedIn may show another (a Premium offer) before it.
  const dialog = page
    .locator('[data-testid="dialog-content"]')
    .or(page.locator('[role="dialog"], dialog[open]').filter({ has: page.getByRole("button", { name: FORM_BUTTON }) }))
    .first();
  const button = (name: RegExp) => dialog.getByRole("button", { name });
  /**
   * Waits for the form's page to be there: LinkedIn shows the dialog with only a spinner in it first, and a page
   * read then has no questions and no Next. False when its buttons never show.
   */
  const pageShown = () => button(FORM_BUTTON).first().waitFor({ timeout: PAGE_LOAD_MS }).then(() => true, () => false);

  /** The visible field (or radio group) whose question is `label`. */
  async function field(key: string): Promise<{ kind: "radio" | "checkbox" | "select" | "text"; inputs: Locator; options?: string[] } | null> {
    const label = key.replace(/^q:/, "");
    const choice = (await page.evaluate(FIND(label)).catch(() => null)) as { name: string | null; id: string | null; type: string; options: string[] } | null;
    if (choice) {
      const inputs = choice.name ? dialog.locator(`input[name=${JSON.stringify(choice.name)}]`) : dialog.locator(`[id=${JSON.stringify(choice.id ?? "")}]`);
      // Each choice's text, in the order the inputs are found (read in the page, as the scan reads them).
      return { kind: choice.type === "checkbox" ? "checkbox" : "radio", inputs, options: choice.options };
    }
    // A box found as the scan finds its question (its label, else aria-label or placeholder; it may have no id).
    const tag = (await page.evaluate(MARK_FIELD(label)).catch(() => null)) as string | null;
    if (!tag) return null;
    return { kind: tag === "SELECT" ? "select" : "text", inputs: dialog.locator(`[${MARK}]`).first() };
  }


  /** Uploads the tailored resume on a page that asks for one, and picks it. */
  async function attachResume(resumePath: string): Promise<boolean> {
    if (!resumePath) return false;
    const input = dialog.locator("input[type=file]").first();
    if ((await input.count()) === 0) return false;
    const name = resumePath.split(/[\\/]/).pop() ?? "";
    await input.setInputFiles(resumePath);
    return dialog.getByText(name, { exact: false }).first().waitFor({ timeout: 15_000 }).then(() => true, () => false);
  }

  /** Every question on the page showing now, with what it shows. */
  async function questions(): Promise<PageQuestion[]> {
    const found = (await page.evaluate(SCAN)) as Omit<PageQuestion, "key">[];
    return found.map((f) => ({ ...f, key: fieldKey(f.label) }));
  }

  /** Errors the page shows under its fields after Next ("This field is required"). */
  async function pageErrors(): Promise<string[]> {
    const texts = await dialog.locator("[role=alert], .artdeco-inline-feedback--error").allTextContents().catch(() => []);
    return texts.map((t) => t.trim()).filter((t) => t && !/characters?$/i.test(t));
  }

  /** Fills one field; false when the field or the option isn't on the page. */
  async function fillField(step: FillStep, resumePath: string): Promise<boolean> {
    if (step.kind === "resume") return attachResume(resumePath);
    if (step.kind === "decline") return false;
    const found = await field(step.fieldName);
    if (!found) return false;
    await found.inputs.first().scrollIntoViewIfNeeded().catch(() => undefined);
    await pause(page, pace);
    if (found.kind === "radio" || found.kind === "checkbox") {
      const wanted = step.kind === "select" ? step.value : step.kind === "check" ? null : [step.value];
      for (let i = 0; i < (await found.inputs.count()); i++) {
        const input = found.inputs.nth(i);
        const text = found.options?.[i] ?? "";
        if (wanted && !wanted.some((w) => norm(w) === norm(text))) continue;
        await tick(input);
        if (found.kind === "radio") return input.isChecked();
      }
      return (await found.inputs.evaluateAll((all) => all.some((e) => (e as HTMLInputElement).checked)));
    }
    const value = step.kind === "select" ? step.value[0] : step.kind === "check" ? null : step.value;
    if (value == null) return false;
    if (found.kind === "select") {
      const picked = await found.inputs.selectOption({ label: value }).catch(() => []);
      return picked.length > 0;
    }
    await typeInto(found.inputs, value, pace);
    // A box that suggests as you type (city): the first suggestion, when one shows.
    const suggestion = page.locator("[role=listbox] [role=option]").first();
    if (await suggestion.waitFor({ timeout: 1500 }).then(() => true, () => false)) await suggestion.click();
    return sameText(await found.inputs.inputValue(), value) || (await found.inputs.inputValue()).trim().length > 0;
  }

  /**
   * Ticks a radio or checkbox, as a person would: a click on its label (LinkedIn hides the input itself and draws
   * the circle with its label; a click from code alone doesn't reach the form's own state). Without a label that
   * takes the click, the input is ticked directly. One already ticked is left (clicking a checkbox again would
   * untick it).
   */
  async function tick(input: Locator): Promise<void> {
    if (await input.isChecked().catch(() => false)) return;
    const id = await input.getAttribute("id").catch(() => null);
    const label = id ? dialog.locator(`label[for=${JSON.stringify(id)}]`).first() : null;
    if (label && (await label.count()) > 0) {
      await label.scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => undefined);
      if ((await label.click({ timeout: 3000 }).then(() => true, () => false)) && (await input.isChecked().catch(() => false))) return;
    }
    await input.scrollIntoViewIfNeeded().catch(() => undefined);
    await input.check({ force: true, timeout: 5000 }).catch(() => input.evaluate((e) => (e as HTMLInputElement).click()));
  }

  return {
    async open(url) {
      await page.goto(url, { waitUntil: "domcontentloaded" });
      const apply = page.locator('[aria-label="Easy Apply to this job"]').first();
      // Easy Apply, or LinkedIn saying the posting is closed, whichever shows first.
      const closedNote = page.locator("main").getByText(CLOSED).first();
      const shown = await Promise.any([
        apply.waitFor({ timeout: 15_000 }).then(() => "apply" as const),
        closedNote.waitFor({ timeout: 15_000 }).then(() => "closed" as const),
      ]).catch(() => "none" as const);
      const text = (await page.locator("main").first().innerText().catch(() => "")).slice(0, 3000);
      if (shown === "closed" || CLOSED.test(text)) return "closed";
      if (shown === "none" || APPLIED.test(text)) return "no_form";
      await pause(page, pace);
      await apply.click();
      if (!(await dialog.waitFor({ timeout: 15_000 }).then(() => true, () => false))) return "no_form";
      // Still "ok" when its page never loads: going through it then stops there, for you to look at.
      await pageShown();
      return "ok";
    },

    async openFields(known) {
      return (await questions())
        .filter((q) => q.required && q.value.length === 0 && !known.includes(q.key))
        .map(({ key, label, kind, options }) => ({ key, label, kind, options }));
    },

    pageQuestions: questions,

    async discard() {
      // Closing the dialog asks whether to save the application: Discard keeps nothing. LinkedIn's form is a
      // <dialog> element (older ones: role="dialog").
      // The form's own close button, not another dialog's (a Premium offer's).
      const closer = "button:is([aria-label=\"Dismiss\"], [aria-label*=\"close\" i])";
      const close = page
        .locator(":is(dialog, [role=\"dialog\"])")
        .filter({ has: page.getByRole("button", { name: FORM_BUTTON }) })
        .locator(closer)
        .or(page.locator(`:is(dialog, [role="dialog"]):has([data-testid="dialog-content"]) ${closer}`))
        .first();
      if ((await close.count()) > 0) await close.click().catch(() => undefined);
      const discard = page.getByRole("button", { name: /^discard$/i }).first();
      if (await discard.waitFor({ timeout: 5000 }).then(() => true, () => false)) await discard.click();
      return page.locator('[data-testid="dialog-content"]').first().waitFor({ state: "detached", timeout: 5000 }).then(() => true, () => false);
    },

    // A field that won't take a value (the page changed under it) is one it couldn't fill, not the end of the run.
    fill: (step: FillStep, resumePath: string) => fillField(step, resumePath).catch(() => false),

    async nextPage(resumePath) {
      // A resume page: your tailored resume, uploaded and picked, rather than whichever LinkedIn has; with none of
      // ours ("" when you chose the resume on LinkedIn), LinkedIn's stays picked.
      if (resumePath && (await dialog.locator("input[type=file]").count()) > 0 && /resume/i.test(await dialog.innerText())) await attachResume(resumePath);
      const review = button(/^review$/i);
      const next = button(/^(next|continue)$/i);
      const target = (await review.count()) > 0 ? review : next;
      if ((await target.count()) === 0) return (await button(/submit application/i).count()) > 0 ? "review" : "stuck";
      const before = await dialog.innerText().catch(() => "");
      await pause(page, pace);
      await target.first().click();
      await page.waitForTimeout(1500);
      // Slow to answer: the same page, with no errors on it, is still on its way to the next one.
      for (let waited = 0; waited < SLOW_NEXT_MS; waited += 500) {
        if ((await pageErrors()).length > 0 || (await dialog.innerText().catch(() => "")) !== before) break;
        await page.waitForTimeout(500);
      }
      await pageShown();
      if ((await pageErrors()).length > 0) return "stuck";
      if ((await button(/submit application/i).count()) > 0) return "review";
      return (await dialog.innerText().catch(() => "")) === before ? "stuck" : "next";
    },

    async has(fieldName) {
      return (await field(fieldName)) != null;
    },

    async values(steps) {
      const out: Record<string, string> = {};
      for (const s of steps) {
        if (s.kind === "resume" || s.kind === "decline") continue;
        const found = await field(s.fieldName).catch(() => null);
        if (!found) continue;
        if (found.kind === "radio" || found.kind === "checkbox") {
          const picked: string[] = [];
          for (let i = 0; i < (await found.inputs.count()); i++) {
            const input = found.inputs.nth(i);
            if (await input.isChecked()) picked.push(found.options?.[i] ?? "");
          }
          out[s.fieldName] = picked.join(", ");
        } else if (found.kind === "select") {
          out[s.fieldName] = (await found.inputs.evaluate((e) => (e as HTMLSelectElement).selectedOptions[0]?.textContent?.trim() ?? "")) ?? "";
        } else {
          out[s.fieldName] = await found.inputs.inputValue();
        }
      }
      return out;
    },

    async challenge() {
      if (/\/checkpoint\/|captcha/i.test(page.url())) return true;
      if ((await page.locator("iframe[src*=captcha], iframe[title*=captcha i]").count()) > 0) return true;
      return CHECK.test((await page.locator("body").innerText().catch(() => "")).slice(0, 4000));
    },

    emailCode: async () => false,
    enterEmailCode: async () => false,

    async confirmation() {
      const text = await page.locator("body").innerText().catch(() => "");
      const m = SENT.exec(text);
      if (!m) return null;
      return text.slice(Math.max(0, m.index - 100), m.index + 200).trim();
    },

    async submit() {
      const send = button(/submit application/i);
      if ((await send.count()) === 0) throw new SubmitBlocked("the form isn't on its last page yet (no Submit button), so a page still needs something");
      await pause(page, pace);
      await send.first().click();
    },

    async screenshot() {
      return new Uint8Array(await page.screenshot({ fullPage: false }));
    },

    async focus() {
      await page.bringToFront();
    },

    closed: () => page.isClosed(),
  };
}
