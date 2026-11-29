// Search: in the order a job goes through, with target roles and scoring saved from their own cards (saving one
// keeps the other as it is).
import { expect, test } from "@playwright/test";
import { E2E_USER, localAdmin } from "./local";

const db = localAdmin();

test("saves target roles and scoring separately, each keeping the other", async ({ page }) => {
  const { data: before } = await db.from("match_criteria").select("*").eq("user_id", E2E_USER.id).maybeSingle();
  await db.from("match_criteria").upsert({ ...(before ?? {}), user_id: E2E_USER.id, roles: ["Staff Engineer"], threshold: 60 });
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/app/search");
    for (const heading of ["What you're looking for", "Which postings get saved", "How saved jobs are scored", "Checking your filters"]) {
      await expect(page.getByRole("heading", { name: heading })).toBeVisible();
    }
    await expect(page.getByText("LinkedIn search").first()).toBeVisible();
    if (process.env.E2E_SHOTS) await page.screenshot({ path: `${process.env.E2E_SHOTS}/search-phone.png` });

    // Scoring saved: the roles stay.
    await page.getByLabel("Match threshold (0–100)").fill("72");
    await page.getByRole("button", { name: "Save criteria" }).click();
    await expect(page.getByText(/Saved\. New jobs are matched/)).toBeVisible();
    const after = async () => (await db.from("match_criteria").select("roles, threshold").eq("user_id", E2E_USER.id).single()).data;
    expect(await after()).toEqual({ roles: ["Staff Engineer"], threshold: 72 });

    // A role removed and saved: the threshold stays.
    await page.getByRole("button", { name: /Remove Staff Engineer/ }).click();
    await page.getByRole("button", { name: "Save roles" }).click();
    await expect(page.getByText(/Saved\. Scoring and the next LinkedIn search/)).toBeVisible();
    expect(await after()).toEqual({ roles: [], threshold: 72 });
  } finally {
    if (before) await db.from("match_criteria").upsert(before);
    else await db.from("match_criteria").delete().eq("user_id", E2E_USER.id);
  }
});

test("role suggestions show in full, below the card's edge", async ({ page }) => {
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.goto("/app/search");
  await page.getByPlaceholder(/Add another role|Senior Software Engineer/).fill("Engineer");
  const list = page.getByRole("listbox");
  await expect(list).toBeVisible();
  // Each suggestion can be clicked: nothing (the card's edge, the next card) covers the last one.
  const last = list.getByRole("option").last();
  await last.scrollIntoViewIfNeeded();
  const box = (await last.boundingBox())!;
  const hit = await page.evaluate(([x, y]) => document.elementFromPoint(x, y)?.closest('[role="option"]')?.textContent ?? null, [box.x + box.width / 2, box.y + box.height / 2]);
  expect(hit).toBe(await last.textContent());
  if (process.env.E2E_SHOTS) await page.screenshot({ path: `${process.env.E2E_SHOTS}/search-suggestions.png` });
});

test("dragging a role moves the others as it goes, and saves in that order", async ({ page }) => {
  const { data: before } = await db.from("match_criteria").select("*").eq("user_id", E2E_USER.id).maybeSingle();
  await db.from("match_criteria").upsert({ ...(before ?? {}), user_id: E2E_USER.id, roles: ["Alpha Engineer", "Beta Engineer", "Gamma Engineer", "Delta Engineer"] });
  try {
    await page.setViewportSize({ width: 1400, height: 900 });
    await page.goto("/app/search");
    const chips = page.getByRole("list", { name: "Target roles, in order" }).getByRole("listitem");
    const chip = (name: string) => chips.filter({ hasText: name });
    // Delta to the front, by its left half of Alpha: LinkedIn's three are then Delta, Alpha, Beta.
    await chip("Delta Engineer").dragTo(chip("Alpha Engineer"), { targetPosition: { x: 4, y: 8 } });
    await expect(chips.first()).toContainText("Delta Engineer");
    if (process.env.E2E_SHOTS) await page.screenshot({ path: `${process.env.E2E_SHOTS}/search-drag.png` });
    await page.getByRole("button", { name: "Save roles" }).click();
    await expect(page.getByText(/Saved\. Scoring and the next LinkedIn search/)).toBeVisible();
    const { data } = await db.from("match_criteria").select("roles").eq("user_id", E2E_USER.id).single();
    expect(data!.roles).toEqual(["Delta Engineer", "Alpha Engineer", "Beta Engineer", "Gamma Engineer"]);
  } finally {
    if (before) await db.from("match_criteria").upsert(before);
    else await db.from("match_criteria").delete().eq("user_id", E2E_USER.id);
  }
});

test("on a phone: move a role up, tap seniority chips, and check saved jobs before removing any", async ({ page }) => {
  const { data: before } = await db.from("match_criteria").select("*").eq("user_id", E2E_USER.id).maybeSingle();
  await db.from("match_criteria").upsert({ ...(before ?? {}), user_id: E2E_USER.id, roles: ["Staff Engineer", "Platform Engineer"], seniority: [] });
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/app/search");
    // The second role moves up with its arrow (dragging doesn't work by touch).
    await page.getByRole("button", { name: "Move Platform Engineer up" }).click();
    await page.getByRole("button", { name: "Save roles" }).click();
    await expect(page.getByText(/Saved\. Scoring and the next LinkedIn search/)).toBeVisible();
    const now = async () => (await db.from("match_criteria").select("roles, seniority").eq("user_id", E2E_USER.id).single()).data;
    expect((await now())!.roles).toEqual(["Platform Engineer", "Staff Engineer"]);

    // Seniority chips toggle like checkboxes.
    await page.getByText("Senior", { exact: true }).click();
    await page.getByText("Staff", { exact: true }).click();
    await page.getByRole("button", { name: "Save criteria" }).click();
    await expect(page.getByText(/Saved\. New jobs are matched/)).toBeVisible();
    expect((await now())!.seniority).toEqual(["senior", "staff"]);

    // Checking saved jobs removes nothing; it says what would go.
    await page.getByRole("button", { name: "Check saved jobs" }).click();
    await expect(page.getByRole("status").filter({ hasText: /saved jobs/ })).toBeVisible();
    if (process.env.E2E_SHOTS) await page.screenshot({ path: `${process.env.E2E_SHOTS}/search-phone-bottom.png`, fullPage: true });
  } finally {
    if (before) await db.from("match_criteria").upsert(before);
    else await db.from("match_criteria").delete().eq("user_id", E2E_USER.id);
  }
});
