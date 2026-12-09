// To do's From recruiters: a recruiter's Paraform list, its role with drafted answers to approve, and Paraform's
// suggestions alongside to add or set aside.
import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { E2E_USER, localAdmin } from "./local";

const db = localAdmin();
const userId = E2E_USER.id;
const tag = randomUUID().slice(0, 8);
const listId = `e2elist${tag}`.padEnd(24, "0");
const jobIds: string[] = [];
let companyId = "";

/** A job for a role on the list, and the user's match on it. */
async function role(roleId: string, title: string, score: number) {
  const { data: job, error } = await db
    .from("jobs")
    .insert({
      company_id: companyId, company_name: `E2E Paraco ${tag}`, source: "paraform", external_id: roleId, url: `https://www.paraform.com/lists/${listId}/role/${roleId}`,
      title, location: "United States", remote_type: "remote", salary_min: 160000, salary_max: 190000, salary_currency: "USD", dedup_key: `${tag}-${roleId}`,
    })
    .select("id")
    .single();
  if (error) throw new Error(error.message);
  jobIds.push(job.id);
  const { data: match } = await db.from("matches").insert({ user_id: userId, job_id: job.id, hard_filter_passed: true, score, status: "scored" }).select("id").single();
  return { jobId: job.id, matchId: match!.id };
}

test.beforeEach(async () => {
  const { data } = await db.from("companies").insert({ name: `E2E Paraco ${tag}`, ats: "other" }).select("id").single();
  companyId = data!.id;
  const sent = await role(`r1${tag}`, `E2E Full-Stack Product Engineer ${tag}`, 86);
  await role(`s1${tag}`, `E2E Staff Engineer ${tag}`, 81);
  await role(`s2${tag}`, `E2E Product Engineer ${tag}`, 72);
  const { data: app } = await db.from("applications").insert({ user_id: userId, job_id: sent.jobId, match_id: sent.matchId, status: "queued" }).select("id").single();
  await db.from("application_questions").insert([
    { application_id: app!.id, question: "Resume", bucket: "auto", field_type: "file", sort_order: 0 },
    { application_id: app!.id, question: "Largest feature you owned end to end?", bucket: "drafted", field_type: "textarea", answer: "Jobrx: the whole product, alone.", sort_order: 1 },
    { application_id: app!.id, question: "Are you a US citizen living in the continental US?", bucket: "auto", field_type: "textarea", answer: "Yes", sort_order: 2 },
  ]);
  await db.from("user_settings").upsert({
    user_id: userId,
    key: "paraform_lists",
    value: [{
      id: listId, recruiter: "Marc Tullett", subject: "A role that looks close", found_at: new Date(Date.now() - 3 * 3600_000).toISOString(), checked_at: new Date().toISOString(),
      recruiter_roles: [`r1${tag}`], suggested: [`s1${tag}`, `s2${tag}`], wanted: [], dismissed: [],
    }],
  });
});

test.afterEach(async () => {
  await db.from("applications").delete().in("job_id", jobIds);
  await db.from("matches").delete().in("job_id", jobIds);
  await db.from("jobs").delete().in("id", jobIds);
  await db.from("companies").delete().eq("id", companyId);
  await db.from("user_settings").delete().eq("user_id", userId).eq("key", "paraform_lists");
});

test("shows the recruiter's role with its drafted answers, approves it, and adds or sets aside a suggestion", async ({ page }) => {
  await page.goto("/app/todo?tab=recruiters");
  await expect(page.getByRole("link", { name: /From recruiters/ })).toHaveAttribute("aria-current", "page");
  await expect(page.getByText("Marc Tullett on Paraform")).toBeVisible();
  await expect(page.getByRole("link", { name: "Open the list" })).toHaveAttribute("href", `https://www.paraform.com/lists/${listId}`);

  const card = page.getByRole("listitem", { name: `E2E Full-Stack Product Engineer ${tag} at E2E Paraco ${tag}` });
  await expect(card.getByText("86")).toBeVisible();
  await expect(card.getByText("Largest feature you owned end to end?")).toBeVisible();
  await expect(card.getByText("Jobrx: the whole product, alone.")).toBeVisible();
  // The resume isn't an answer to show.
  await expect(card.getByText("Resume", { exact: true })).toHaveCount(0);

  // Paraform's suggestions, best first.
  const more = page.getByRole("region", { name: "Also on Marc Tullett's list" });
  await expect(more.getByRole("listitem")).toHaveText([new RegExp(`E2E Staff Engineer ${tag}`), new RegExp(`E2E Product Engineer ${tag}`)]);
  await more.getByRole("button", { name: `Add E2E Staff Engineer ${tag} at E2E Paraco ${tag}` }).click();
  await expect.poll(async () => (await db.from("user_settings").select("value").eq("user_id", userId).eq("key", "paraform_lists").single()).data?.value).toMatchObject([{ wanted: [`s1${tag}`] }]);
  await more.getByRole("button", { name: `Not for me: E2E Product Engineer ${tag} at E2E Paraco ${tag}` }).click();
  await expect.poll(async () => (await db.from("user_settings").select("value").eq("user_id", userId).eq("key", "paraform_lists").single()).data?.value).toMatchObject([{ dismissed: [`s2${tag}`] }]);

  // The added one is now one of the list's roles, waiting to be prepared.
  const added = page.getByRole("listitem", { name: `E2E Staff Engineer ${tag} at E2E Paraco ${tag}` });
  await expect(added.getByText("Its answers are drafted on the next run, whatever its score.")).toBeVisible();

  await card.getByRole("button", { name: /^Approve / }).click();
  await expect
    .poll(async () => (await db.from("applications").select("status").eq("job_id", jobIds[0]).single()).data?.status)
    .toBe("approved");
});
