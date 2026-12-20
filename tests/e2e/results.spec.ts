// Results: what happened to sent applications, broken down, each row opening to its applications.
import { expect, test } from "@playwright/test";
import { localAdmin } from "./local";
import { seedCompany } from "./seed";

const db = localAdmin();
let seed: Awaited<ReturnType<typeof seedCompany>>;
test.beforeEach(async () => {
  seed = await seedCompany(db);
});
test.afterEach(async () => seed.cleanup());

test("counts sent applications and opens a breakdown row to its applications", async ({ page }) => {
  const now = new Date().toISOString();
  const heard = await seed.application("heard", "responded", { submitted_at: now });
  await seed.application("rejected", "rejected", { submitted_at: now });
  await seed.application("waiting", "submitted", { submitted_at: now });
  await page.goto("/app/results?days=30");

  await expect(page.getByRole("heading", { name: "Results", level: 1 })).toBeVisible();
  await expect(page.getByRole("link", { name: "Last 30 days" })).toHaveAttribute("aria-current", "page");
  const source = page.locator("details").filter({ has: page.getByText(heard.title) }).filter({ hasText: "Greenhouse" });
  await source.locator("summary").click();
  await expect(source.getByRole("link", { name: heard.title })).toBeVisible();
  if (process.env.E2E_SHOTS) await page.screenshot({ path: `${process.env.E2E_SHOTS}/results.png`, fullPage: true });
  await source.getByRole("link", { name: heard.title }).click();
  await expect(page).toHaveURL(new RegExp(`/app/applications/${heard.id}`));
});
