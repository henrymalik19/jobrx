// To do, Recruiters to meet: this week's recruiters, connected with together, and a hello to one who accepted;
// and its part of Settings.
import { expect, test, type Locator } from "@playwright/test";
import { mondayOf } from "@/server/modules/outreach/recruiters";
import { localAdmin } from "./local";
import { seedCompany } from "./seed";

const db = localAdmin();
let seed: Awaited<ReturnType<typeof seedCompany>>;
let before: unknown;
test.beforeEach(async () => {
  seed = await seedCompany(db);
  before = (await db.from("user_settings").select("value").eq("user_id", seed.userId).eq("key", "linkedin_outreach").maybeSingle()).data?.value ?? null;
  await db.from("user_settings").upsert({ user_id: seed.userId, key: "linkedin_outreach", value: { recruiters: true } });
});
test.afterEach(async () => {
  await db.from("recruiter_targets").delete().eq("user_id", seed.userId).like("company", `%${seed.tag}%`);
  if (before == null) await db.from("user_settings").delete().eq("user_id", seed.userId).eq("key", "linkedin_outreach");
  else await db.from("user_settings").upsert({ user_id: seed.userId, key: "linkedin_outreach", value: before as never });
  await seed.cleanup();
});

/** Types into a box once the page is interactive (a fill before then can be undone by it starting up). */
async function type(box: Locator, text: string) {
  await expect(async () => {
    await box.fill(text);
    await expect(box).toHaveValue(text, { timeout: 500 });
  }).toPass();
}

test("connects with this week's recruiters together, and says hello to one who accepted", async ({ page }) => {
  const week = mondayOf(new Date());
  const company = (name: string) => `${name} ${seed.tag}`;
  const { data: targets, error } = await db
    .from("recruiter_targets")
    .insert([
      { user_id: seed.userId, company: company("Bjak"), company_key: company("bjak"), week, roles: 9, best: 84, applied: 0, searched_at: new Date().toISOString() },
      { user_id: seed.userId, company: company("SoTalent"), company_key: company("sotalent"), week, roles: 3, best: 82, applied: 0, searched_at: new Date().toISOString() },
      { user_id: seed.userId, company: company("Medallion"), company_key: company("medallion"), week, roles: 3, best: 82, applied: 1, searched_at: new Date().toISOString() },
      { user_id: seed.userId, company: company("Thinkahead"), company_key: company("thinkahead"), week, roles: 1, best: 82, applied: 0 },
    ])
    .select("id, company");
  expect(error).toBeNull();
  const target = (name: string) => targets!.find((t) => t.company === company(name))!.id;
  const person = (name: string, key: string, at: string, extra: Record<string, unknown>) => ({
    user_id: seed.userId, kind: "linkedin_contact", target_id: target(at), contact_role: "recruiter", company: company(at), person_name: name,
    person_title: "Technical Recruiter", person_key: `${key}-${seed.tag}`, link_url: `https://www.linkedin.com/in/${key}-${seed.tag}/`, ...extra,
  });
  const { data: people, error: e2 } = await db
    .from("outreach")
    .insert([
      person("Priya Nair", "priya", "Bjak", { status: "new", agency: false }),
      person("Tom Alvarez", "tom", "SoTalent", { status: "new", agency: true }),
      person("Avery Chen", "avery", "Medallion", { status: "accepted", agency: false, accepted_at: new Date(Date.now() - 2 * 86_400_000).toISOString(), message_draft: "Hi Avery, thanks for connecting!" }),
    ] as never)
    .select("id, person_name");
  expect(e2).toBeNull();
  const id = (name: string) => people!.find((p) => p.person_name === name)!.id;

  await page.goto("/app/todo?tab=meet");
  await expect(page.getByRole("listitem").filter({ hasText: "Tom Alvarez" }).getByText("Agency", { exact: true })).toBeVisible();
  await expect(page.getByRole("listitem").filter({ hasText: company("Thinkahead") }).getByText("Nobody found yet")).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Hello to Avery Chen" })).toHaveValue("Hi Avery, thanks for connecting!");
  if (process.env.E2E_SHOTS) await page.screenshot({ path: `${process.env.E2E_SHOTS}/recruiters-to-meet.png`, fullPage: true });

  await expect(async () => {
    await page.getByRole("button", { name: "Select all" }).click();
    await expect(page.getByText("2 selected")).toBeVisible({ timeout: 500 });
  }).toPass();
  await page.getByRole("button", { name: "Connect with 2 on LinkedIn" }).click();
  await expect(page.getByRole("listitem").filter({ hasText: "Priya Nair" }).getByText("Filling in")).toBeVisible();
  const { data: asked } = await db.from("outreach").select("runner_step, with_note").in("id", [id("Priya Nair"), id("Tom Alvarez")]);
  expect(asked).toEqual([{ runner_step: "fill", with_note: false }, { runner_step: "fill", with_note: false }]);

  await type(page.getByRole("textbox", { name: "Hello to Avery Chen" }), "Hi Avery, great to connect. I'm looking for backend roles.");
  await page.getByRole("button", { name: "Fill in" }).click();
  await expect(page.getByRole("listitem").filter({ hasText: "accepted 2 days ago" }).getByText("Filling in")).toBeVisible();
  const { data: hello } = await db.from("outreach").select("message_draft, runner_step").eq("id", id("Avery Chen")).single();
  expect(hello).toEqual({ message_draft: "Hi Avery, great to connect. I'm looking for backend roles.", runner_step: "fill" });

  await page.getByRole("button", { name: `Skip ${company("Thinkahead")}` }).click();
  await expect(page.getByRole("listitem").filter({ hasText: company("Thinkahead") })).toHaveCount(0);
});

test("Settings saves the recruiters to meet choices", async ({ page }) => {
  await page.goto("/app/settings");
  const form = page.locator("form").filter({ has: page.getByLabel("Recruiters a week") });
  await type(form.getByLabel("Recruiters a week"), "12");
  await type(form.getByLabel("Always include: add a company"), "Stripe");
  await form.getByRole("button", { name: "Add", exact: true }).first().click();
  await expect(form.getByRole("button", { name: "Remove Stripe" })).toBeVisible();
  await form.getByLabel("Include staffing agencies").uncheck();
  await form.getByRole("button", { name: "Save" }).click();
  await expect(form.getByText("Saved.")).toBeVisible();
  if (process.env.E2E_SHOTS) await form.screenshot({ path: `${process.env.E2E_SHOTS}/recruiters-settings.png` });
  const { data } = await db.from("user_settings").select("value").eq("user_id", seed.userId).eq("key", "linkedin_outreach").single();
  expect(data?.value).toMatchObject({ recruiters: true, recruiters_per_week: 12, recruiters_agencies: false, recruiters_always: ["Stripe"] });
});
