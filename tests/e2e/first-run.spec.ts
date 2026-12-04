// What a new member meets before anything is set up, and the app's way out of dead ends: Applying says where to
// get the apply runner, the phone menu closes like a menu, and a missing page offers a way back.
import { expect, test } from "@playwright/test";
import { E2E_USER, localAdmin } from "./local";

const db = localAdmin();

test("Overview shows Get set up, ticks steps from real data, and hides it once all are done", async ({ page }) => {
  // Keep whatever other tests left on the profile and criteria, and put it back after.
  const { data: profile } = await db.from("profiles").select("first_name, last_name, email").eq("user_id", E2E_USER.id).maybeSingle();
  const { data: criteria } = await db.from("match_criteria").select("roles").eq("user_id", E2E_USER.id).maybeSingle();
  await db.from("user_settings").delete().eq("user_id", E2E_USER.id).like("key", "apply_runner%");
  try {
    await db.from("profiles").upsert({ user_id: E2E_USER.id, first_name: null, last_name: null, email: null });
    await db.from("match_criteria").upsert({ user_id: E2E_USER.id, roles: [] });
    await page.goto("/app");
    const card = page.getByRole("heading", { name: "Get set up" }).locator("xpath=ancestor::*[@data-slot='card'][1]");
    await expect(card.getByText("3 of 3 steps left.")).toBeVisible();
    await expect(card.getByRole("link", { name: "Open Profile" })).toHaveAttribute("href", "/app/profile");
    await expect(card.getByRole("link", { name: "Open Search" })).toHaveAttribute("href", "/app/search");
    await expect(card.getByRole("link", { name: "Get the app for Mac or Windows" })).toHaveAttribute("href", /releases\/latest$/);

    // Profile and roles done: those two tick off.
    await db.from("profiles").upsert({ user_id: E2E_USER.id, first_name: "E2E", last_name: "User", email: E2E_USER.email });
    await db.from("match_criteria").upsert({ user_id: E2E_USER.id, roles: ["Platform Engineer"] });
    await page.reload();
    await expect(card.getByText("1 of 3 steps left.")).toBeVisible();
    await expect(card.getByText("Fill in your profile (done)")).toBeAttached();
    await expect(card.getByRole("link", { name: "Open Profile" })).toHaveCount(0);

    // The desktop app reports: all done, and the card goes away.
    const now = new Date().toISOString();
    await db.from("user_settings").upsert({ user_id: E2E_USER.id, key: "apply_runner:e2e-setup", value: { version: "", message: "", localChanges: false, startedAt: now, seenAt: now, behind: false, stoppedAt: null, runnerId: "e2e-setup", machine: "E2E-PC" } });
    await page.reload();
    await expect(page.getByRole("heading", { name: "Overview" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Discovery" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Get set up" })).toHaveCount(0);
  } finally {
    await db.from("user_settings").delete().eq("user_id", E2E_USER.id).eq("key", "apply_runner:e2e-setup");
    await db.from("profiles").upsert({ user_id: E2E_USER.id, first_name: profile?.first_name ?? null, last_name: profile?.last_name ?? null, email: profile?.email ?? null });
    await db.from("match_criteria").upsert({ user_id: E2E_USER.id, roles: criteria?.roles ?? [] });
  }
});

test("Applying says where to get the runner until one has reported", async ({ page }) => {
  await db.from("user_settings").delete().eq("user_id", E2E_USER.id).like("key", "apply_runner%");
  await page.goto("/app/applying");
  const status = page.getByRole("status").filter({ hasText: "isn't set up yet" });
  await expect(status).toBeVisible();
  await expect(status.getByRole("link", { name: "get the Jobrx app for Mac or Windows" })).toHaveAttribute("href", /github\.com\/.+\/releases\/latest$/);

  // Once a runner has reported (here, three days ago and now off), it says when it was last seen, in days.
  const seen = new Date(Date.now() - 3 * 86_400_000).toISOString();
  await db.from("user_settings").upsert({ user_id: E2E_USER.id, key: "apply_runner:e2e-old", value: { version: "", message: "", localChanges: false, startedAt: seen, seenAt: seen, behind: false, stoppedAt: seen, runnerId: "e2e-old", machine: "E2E-PC" } });
  try {
    await page.reload();
    await expect(page.getByRole("status").filter({ hasText: "Runner is off (last seen 3d ago)." })).toBeVisible();
    await expect(page.getByText("isn't set up yet")).toHaveCount(0);
  } finally {
    await db.from("user_settings").delete().eq("user_id", E2E_USER.id).eq("key", "apply_runner:e2e-old");
  }
});

test("the phone menu closes on Escape and on a tap outside it", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/app");
  const menu = page.getByRole("button", { name: "Menu" });
  const nav = page.locator("#mobile-menu");
  // A click before the page has hydrated does nothing, so open it until it's open (never toggling it shut).
  const open = () =>
    expect(async () => {
      if ((await menu.getAttribute("aria-expanded")) !== "true") await menu.click();
      await expect(nav).toBeVisible({ timeout: 1_000 });
    }).toPass();

  await open();
  await expect(nav.getByRole("link", { name: "Settings" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(nav).toHaveCount(0);
  await expect(menu).toBeFocused();

  await open();
  await page.mouse.click(200, 800);
  await expect(nav).toHaveCount(0);
});

test("a page that doesn't exist says so and links to Overview", async ({ page }) => {
  const res = await page.goto("/app/no-such-page");
  expect(res?.status()).toBe(404);
  await expect(page.getByRole("heading", { name: "Page not found" })).toBeVisible();
  await page.getByRole("link", { name: "Go to Overview" }).click();
  await page.waitForURL(/\/app$/);
});

test("Settings names LinkedIn properly in the runner's job sites", async ({ page }) => {
  await page.goto("/app/settings");
  await expect(page.getByRole("cell", { name: "Greenhouse", exact: true })).toBeVisible();
  await expect(page.getByRole("cell", { name: "linkedin", exact: true })).toHaveCount(0);
});
