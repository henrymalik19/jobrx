// Outreach: a recruiter's LinkedIn message in To do's From recruiters (its job, the drafted reply, Prepare
// application, Mark replied), and reaching the hiring manager on a sent application (name them, Mark sent).
import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { E2E_USER, localAdmin } from "./local";

const db = localAdmin();
const userId = E2E_USER.id;
const tag = randomUUID().slice(0, 8);
const jobIds: string[] = [];
let messageId = "";
let appId = "";

test.beforeEach(async () => {
  const { data: job } = await db
    .from("jobs")
    .insert({ company_name: `E2E Ramp ${tag}`, source: "greenhouse", external_id: `e2e${tag}`, url: `https://example.test/${tag}`, title: `E2E Senior Engineer ${tag}`, location: "Remote, US", dedup_key: `${tag}-msg` })
    .select("id")
    .single();
  jobIds.push(job!.id);
  await db.from("matches").insert({ user_id: userId, job_id: job!.id, hard_filter_passed: true, score: 84, status: "scored" });
  const { data: msg } = await db
    .from("outreach")
    .insert({
      user_id: userId, kind: "recruiter_message", message_id: `<${tag}@linkedin.test>`, person_name: "Sarah Kim", person_title: "Recruiter at Ramp",
      company: `E2E Ramp ${tag}`, subject: "Senior Software Engineer", message: "Hi, we're hiring on Bill Pay.", link_url: "https://www.linkedin.com/messaging/thread/2-x==/",
      reason: "Remote US, $190–240K.", draft: `Hi Sarah, thanks for reaching out ${tag}.`, job_id: job!.id,
    })
    .select("id")
    .single();
  messageId = msg!.id;

  const { data: sentJob } = await db
    .from("jobs")
    .insert({ company_name: `E2E Truemed ${tag}`, source: "greenhouse", external_id: `e2ehm${tag}`, url: `https://example.test/hm${tag}`, title: `E2E Staff Engineer ${tag}`, dedup_key: `${tag}-hm` })
    .select("id")
    .single();
  jobIds.push(sentJob!.id);
  const { data: app } = await db.from("applications").insert({ user_id: userId, job_id: sentJob!.id, status: "submitted", submitted_at: new Date().toISOString() }).select("id").single();
  appId = app!.id;
  await db.from("outreach").insert({
    user_id: userId, kind: "hiring_manager", application_id: appId, company: `E2E Truemed ${tag}`, subject: "Staff Engineer",
    target: "Engineering Manager, Checkout", reason: "The posting says it's on the Checkout team.", draft: "Hi, I just applied for the Staff role on Checkout. Open to a quick chat?", draft_email: "Subject: Staff role\n\nHi,",
  });
});

test.afterEach(async () => {
  await db.from("outreach").delete().eq("user_id", userId);
  await db.from("applications").delete().in("job_id", jobIds);
  await db.from("matches").delete().in("job_id", jobIds);
  await db.from("jobs").delete().in("id", jobIds);
});

test("shows a recruiter's LinkedIn message with its job and reply, prepares it and marks it replied", async ({ page }) => {
  await page.goto("/app/todo?tab=recruiters");
  const card = page.getByRole("region", { name: `LinkedIn message from Sarah Kim about E2E Ramp ${tag}` }).or(page.locator(`[aria-label="LinkedIn message from Sarah Kim about E2E Ramp ${tag}"]`));
  await expect(card.getByText("Role found")).toBeVisible();
  await expect(card.getByText(`E2E Senior Engineer ${tag}`)).toBeVisible();
  await expect(card.getByText("84", { exact: true })).toBeVisible();
  await expect(card.getByText(`Hi Sarah, thanks for reaching out ${tag}.`)).toBeVisible();
  await expect(card.getByRole("link", { name: "Open in LinkedIn" })).toHaveAttribute("href", "https://www.linkedin.com/messaging/thread/2-x==/");

  await card.getByRole("button", { name: /^Prepare an application:/ }).click();
  await expect.poll(async () => (await db.from("outreach").select("wanted").eq("id", messageId).single()).data?.wanted).toBe(true);
  await card.getByRole("button", { name: /^Mark replied:/ }).click();
  await expect.poll(async () => (await db.from("outreach").select("status").eq("id", messageId).single()).data?.status).toBe("replied");
  await expect(card.getByText("Replied", { exact: true })).toBeVisible();
});

test("names the hiring manager and marks the note sent, with a follow-up reminder", async ({ page }) => {
  await page.goto(`/app/applications/${appId}`);
  const card = page.locator('[aria-label="Reach the hiring manager"]');
  await expect(card.getByText("Engineering Manager, Checkout")).toBeVisible();
  await expect(card.getByText(/of 300 characters/)).toBeVisible();
  await expect(card.getByRole("link", { name: "Search LinkedIn" })).toHaveAttribute("href", /linkedin\.com\/search\/results\/people\/\?keywords=Engineering\+Manager/);

  await card.getByRole("button", { name: "Found them: add name" }).click();
  await card.getByLabel("Name").fill("Dana Lee");
  await card.getByLabel("LinkedIn profile").fill("https://www.linkedin.com/in/dana-lee");
  await card.getByRole("button", { name: "Save" }).click();
  await expect(card.getByText("Dana Lee")).toBeVisible();
  await expect(card.getByRole("link", { name: "Open their profile" })).toHaveAttribute("href", "https://www.linkedin.com/in/dana-lee");

  await card.getByRole("button", { name: "Mark sent" }).click();
  await expect(card.getByText(/you'll get a reminder to follow up\.$/)).toBeVisible();
  const { data } = await db.from("outreach").select("status, follow_up_at").eq("application_id", appId).single();
  expect(data!.status).toBe("sent");
  expect(new Date(data!.follow_up_at!).getTime() - Date.now()).toBeGreaterThan(4.9 * 86_400_000);
});
