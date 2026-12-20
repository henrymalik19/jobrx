// Settings opens, with the Versions card and the daily email; the sidebar version is for admins only (the test user is a member).
import { expect, test } from "@playwright/test";
import { E2E_USER, localAdmin } from "./local";

test("opens Settings with the versions, and no sidebar version for a member", async ({ page }) => {
  await page.goto("/app/settings");
  await expect(page.getByText("Versions", { exact: true })).toBeVisible();
  await expect(page.getByText("Apply runner").first()).toBeVisible();
  await expect(page.locator("aside").getByRole("link", { name: /^v / })).toHaveCount(0);
});

test("lists each running runner by its computer", async ({ page }) => {
  const db = localAdmin();
  const now = new Date().toISOString();
  const base = { version: "abc1234", message: "A commit", localChanges: false, startedAt: now, seenAt: now, behind: false, stoppedAt: null, autoUpdate: true };
  await db.from("user_settings").upsert([
    { user_id: E2E_USER.id, key: "apply_runner:e2e-mac", value: { ...base, runnerId: "e2e-mac", machine: "Malik-MacBook", appVersion: "0.1.2", open: ["a"] } },
    { user_id: E2E_USER.id, key: "apply_runner:e2e-pc", value: { ...base, runnerId: "e2e-pc", machine: "DESKTOP-PC", appVersion: "0.1.2" } },
  ]);
  try {
    await page.goto("/app/settings");
    await expect(page.getByText("Malik-MacBook")).toBeVisible();
    await expect(page.getByText("DESKTOP-PC")).toBeVisible();
    await expect(page.getByText(/2 of at most 3 runners are running/)).toBeVisible();
    await expect(page.getByText(/Desktop app 0\.1\.2 · Started .* · 1 open/)).toBeVisible();

    // Turning one computer's runner off leaves the other on; turning it back on clears it.
    await page.getByRole("button", { name: "Turn off the runner on Malik-MacBook" }).click();
    await expect(page.getByText("Turning off…")).toBeVisible();
    const { data } = await db.from("user_settings").select("value").eq("user_id", E2E_USER.id).eq("key", "apply_runner_control").single();
    expect((data!.value as { off: string[] }).off).toEqual(["e2e-mac"]);
    // The runner going along with it shows without a reload.
    await db.from("user_settings").update({ value: { ...base, runnerId: "e2e-mac", machine: "Malik-MacBook", appVersion: "0.1.2", open: ["a"], off: true } }).eq("user_id", E2E_USER.id).eq("key", "apply_runner:e2e-mac");
    await expect(page.getByText("Turned off", { exact: true })).toBeVisible({ timeout: 10_000 });
    await page.getByRole("button", { name: "Turn on the runner on Malik-MacBook" }).click();
    await expect(page.getByRole("button", { name: "Turn off the runner on Malik-MacBook" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Turn off the runner on DESKTOP-PC" })).toBeVisible();
    if (process.env.E2E_SHOTS) await page.getByText("Versions", { exact: true }).locator("xpath=ancestor::*[@data-slot='card'][1]").screenshot({ path: `${process.env.E2E_SHOTS}/settings-runners.png` });
  } finally {
    await db.from("user_settings").delete().eq("user_id", E2E_USER.id).in("key", ["apply_runner:e2e-mac", "apply_runner:e2e-pc", "apply_runner_control"]);
  }
});

test("sets the daily email's time, sent to the address the member signs in with", async ({ page }) => {
  const db = localAdmin();
  try {
    await page.goto("/app/settings");
    await expect(page.getByText(`One email a day to ${E2E_USER.email}`)).toBeVisible();
    await page.getByLabel("At", { exact: true }).selectOption("07:30");
    await page.getByLabel("Time zone", { exact: true }).selectOption("America/Chicago");
    await page.getByRole("button", { name: "Save" }).first().click();
    await expect(page.getByRole("status").filter({ hasText: "Saved." })).toBeVisible();
    await expect(page.locator("[data-slot=badge]", { hasText: "7:30 AM" })).toBeVisible();

    const { data } = await db.from("user_settings").select("value").eq("user_id", E2E_USER.id).eq("key", "notifications").single();
    expect(data!.value).toEqual({ digest: "daily", digest_time: "07:30", timezone: "America/Chicago" });
  } finally {
    await db.from("user_settings").delete().eq("user_id", E2E_USER.id).eq("key", "notifications");
  }
});

test("highlights the outreach placeholders: green when filled in, red with a warning when not", async ({ page }) => {
  await page.goto("/app/settings");
  const note = page.getByLabel("Connection note");
  await expect(note).toBeVisible();
  const card = page.getByText("LinkedIn outreach after you apply").locator("xpath=ancestor::*[@data-slot='card'][1]");
  await expect(card.locator("mark.bg-success\\/20").first()).toHaveText("{first_name}");
  await expect(card.getByText(/isn't a placeholder/)).toHaveCount(0);

  await note.fill("Hi {first_name}, the {team} team at {company}. – {my_name}");
  await expect(card.locator("mark.bg-destructive\\/20")).toHaveText("{team}");
  await expect(card.getByText("{team} isn't a placeholder, so it would go out as typed.")).toBeVisible();
  await expect(note).toHaveAttribute("aria-invalid", "true");

  // Insert puts a placeholder where the cursor is.
  await note.fill("Hi , I applied.");
  await note.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(3, 3));
  await card.getByRole("button", { name: "{first_name}" }).click();
  await expect(note).toHaveValue("Hi {first_name}, I applied.");
  // The connection note's count (the follow-up note has its own below it).
  await expect(card.getByText(/About \d+ of 200 characters once filled in\./).first()).toHaveText("About 19 of 200 characters once filled in.");
  await note.fill("Hi {first_name}, {team}");
  if (process.env.E2E_SHOTS) await card.screenshot({ path: `${process.env.E2E_SHOTS}/settings-outreach.png` });
});
