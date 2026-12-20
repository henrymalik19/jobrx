// To do, Follow up: a quiet application's follow-up, filled in on LinkedIn or passed over; and its Settings.
import { expect, test } from "@playwright/test";
import { localAdmin } from "./local";
import { seedCompany } from "./seed";

const db = localAdmin();
let seed: Awaited<ReturnType<typeof seedCompany>>;
let before: unknown;
test.beforeEach(async () => {
  seed = await seedCompany(db);
  before = (await db.from("user_settings").select("value").eq("user_id", seed.userId).eq("key", "linkedin_outreach").maybeSingle()).data?.value ?? null;
  await db.from("user_settings").upsert({ user_id: seed.userId, key: "linkedin_outreach", value: { hiring_manager: true, recruiter: true } });
});
test.afterEach(async () => {
  await db.from("outreach").delete().eq("user_id", seed.userId).like("company", `%${seed.tag}%`);
  if (before == null) await db.from("user_settings").delete().eq("user_id", seed.userId).eq("key", "linkedin_outreach");
  else await db.from("user_settings").upsert({ user_id: seed.userId, key: "linkedin_outreach", value: before as never });
  await seed.cleanup();
});

const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();

test("follows up on a quiet application, and passes over another", async ({ page }) => {
  const quiet = await seed.application("quiet", "confirmed", { submitted_at: daysAgo(9) });
  const other = await seed.application("other", "submitted", { submitted_at: daysAgo(12) });
  const { data: person, error } = await db
    .from("outreach")
    .insert({
      user_id: seed.userId, kind: "linkedin_contact", application_id: quiet.id, contact_role: "hiring_manager", company: `E2E Co ${seed.tag}`,
      person_name: "Dana Ruiz", person_title: "Engineering Manager", person_key: `dana-ruiz-${seed.tag}`, link_url: `https://www.linkedin.com/in/dana-ruiz-${seed.tag}/`,
      status: "accepted", accepted_at: daysAgo(6),
    })
    .select("id")
    .single();
  expect(error).toBeNull();

  await page.goto("/app/todo?tab=followup");
  const row = page.getByRole("listitem").filter({ hasText: quiet.title });
  await expect(row.getByText("Connected")).toBeVisible();
  const box = row.getByRole("textbox", { name: `Follow-up to Dana Ruiz about ${quiet.title}` });
  await expect(box).toHaveValue(/^Hi Dana, following up on my application for the /);
  await expect(page.getByRole("listitem").filter({ hasText: other.title }).getByText(/runner looks on LinkedIn/)).toBeVisible();
  if (process.env.E2E_SHOTS) await page.screenshot({ path: `${process.env.E2E_SHOTS}/follow-up.png`, fullPage: true });

  const mine = "Hi Dana, checking in on my application. Thanks!";
  // Until the page is interactive, a fill can be undone by it starting up.
  await expect(async () => {
    await box.fill(mine);
    await expect(box).toHaveValue(mine, { timeout: 500 });
  }).toPass();
  await row.getByRole("button", { name: "Fill in on LinkedIn" }).click();
  await expect(row.getByText("Filling in", { exact: true })).toBeVisible();
  const { data: filled } = await db.from("outreach").select("message_draft, runner_step, follow_up").eq("id", person!.id).single();
  expect(filled).toEqual({ message_draft: "Hi Dana, checking in on my application. Thanks!", runner_step: "fill", follow_up: true });

  await page.getByRole("button", { name: `Skip following up on ${other.title}` }).click();
  await expect(page.getByRole("listitem").filter({ hasText: other.title })).toHaveCount(0);
  const { data: skipped } = await db.from("applications").select("follow_up").eq("id", other.id).single();
  expect(skipped?.follow_up).toBe("skipped");
});

test("Settings saves the follow-up note, message and days", async ({ page }) => {
  await page.goto("/app/settings");
  const note = page.getByLabel("Follow-up note");
  const text = "Hi {first_name}, I applied {days} days ago. – {my_name}";
  // Until the page is interactive, a fill can be undone by it starting up.
  await expect(async () => {
    await note.fill(text);
    await expect(note).toHaveValue(text, { timeout: 500 });
  }).toPass();
  await page.getByLabel("Follow up after this many days").fill("10");
  const form = page.locator("form").filter({ has: page.getByLabel("Follow-up note") });
  await form.getByRole("button", { name: "Save" }).click();
  await expect(form.getByText("Saved.")).toBeVisible();
  if (process.env.E2E_SHOTS) await form.screenshot({ path: `${process.env.E2E_SHOTS}/follow-up-settings.png` });
  const { data } = await db.from("user_settings").select("value").eq("user_id", seed.userId).eq("key", "linkedin_outreach").single();
  expect(data?.value).toMatchObject({ follow_up_note: "Hi {first_name}, I applied {days} days ago. – {my_name}", follow_up_days: 10 });
});
