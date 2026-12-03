// What a new member meets before anything is set up, and the app's way out of dead ends: Applying says where to
// get the apply runner, the phone menu closes like a menu, and a missing page offers a way back.
import { expect, test } from "@playwright/test";
import { E2E_USER, localAdmin } from "./local";

const db = localAdmin();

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

  await menu.click();
  await expect(nav.getByRole("link", { name: "Settings" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(nav).toHaveCount(0);
  await expect(menu).toBeFocused();

  await menu.click();
  await expect(nav).toBeVisible();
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
