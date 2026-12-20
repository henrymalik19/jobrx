// To do in bulk, against a local Supabase:
//   - approving or skipping many at once, counting ones that already moved on
//   - skipping Ready to approve's old postings, and Undo putting them back where they were
//   - Answer once: a question several applications ask, answered once (a select by its label, whatever
//     each form's option values are), moving the applications with nothing else left
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { createClient } from "@supabase/supabase-js";
import type { Db } from "@/server/db/types";
import { answerOnce, decideMany, listRepeatQuestions, skipOldReady, undoSkips } from "@/server/modules/applications/todo-bulk";
import type {} from "./setup";
import { testUser } from "./users";

const { url: URL, serviceRoleKey: SERVICE } = inject("supabase");
const db = createClient(URL, SERVICE, { auth: { persistSession: false } }) as unknown as Db;

const tag = randomUUID().slice(0, 8);
const now = new Date();
const daysAgo = (n: number) => new Date(now.getTime() - n * 86_400_000).toISOString();
let userId = "";
let cleanupUser = async () => {};
const jobIds: string[] = [];

async function app(name: string, status: string, postedDaysAgo: number): Promise<string> {
  const { data: job, error } = await db
    .from("jobs")
    .insert({ company_name: `Bulkco ${tag}`, source: "greenhouse", external_id: `${tag}${name}`, url: `https://example.test/${tag}/${name}`, title: name, dedup_key: `${tag}-${name}`, posted_at: daysAgo(postedDaysAgo) })
    .select("id")
    .single();
  if (error) throw new Error(error.message);
  jobIds.push(job!.id);
  const { data } = await db.from("applications").insert({ user_id: userId, job_id: job!.id, status } as never).select("id").single();
  return data!.id;
}

const statusOf = async (id: string) => (await db.from("applications").select("status").eq("id", id).single()).data!.status;

beforeAll(async () => {
  ({ id: userId, cleanup: cleanupUser } = await testUser(db));
});

afterAll(async () => {
  await db.from("question_aliases").delete().like("normalized_text", `%${tag}%`);
  await db.from("questions").delete().like("label", `%${tag}%`);
  await db.from("applications").delete().in("job_id", jobIds);
  await db.from("jobs").delete().in("id", jobIds);
  await cleanupUser();
});

describe("bulk decisions", () => {
  it("approves and skips many, counting ones that already moved on", async () => {
    const [a, b, c] = [await app("a", "queued", 1), await app("b", "manual", 1), await app("c", "queued", 1)];
    await db.rpc("transition_application", { p_application_id: c, p_to: "skipped", p_cause: "user:skip", p_detail: null });
    expect(await decideMany(db, db, userId, [a, b, c], "approve")).toEqual({ done: 2, failed: 1 });
    expect([await statusOf(a), await statusOf(b), await statusOf(c)]).toEqual(["approved", "approved", "skipped"]);
    await expect(decideMany(db, db, userId, [], "skip")).rejects.toThrow(/Pick at least one/);
  });

  it("skips old postings in Ready to approve, and Undo puts them back where they were", async () => {
    const [oldQueued, oldManual, fresh] = [await app("oldq", "queued", 15), await app("oldm", "manual", 12), await app("fresh", "queued", 3)];
    const skipped = await skipOldReady(db, userId, now);
    const mine = skipped.filter((s) => [oldQueued, oldManual, fresh].includes(s.id));
    expect(mine).toEqual(expect.arrayContaining([{ id: oldQueued, from: "queued" }, { id: oldManual, from: "manual" }]));
    expect(mine).toHaveLength(2);
    expect([await statusOf(oldQueued), await statusOf(oldManual), await statusOf(fresh)]).toEqual(["skipped", "skipped", "queued"]);

    expect(await undoSkips(db, userId, mine)).toBe(2);
    expect([await statusOf(oldQueued), await statusOf(oldManual)]).toEqual(["queued", "manual"]);
  });
});

describe("Answer once", () => {
  it("answers a repeated question on every application asking it and moves the ones with nothing left", async () => {
    const [x, y, z] = [await app("x", "needs_input", 2), await app("y", "needs_input", 2), await app("z", "needs_input", 2)];
    const heard = `${tag} How did you hear about this job?`;
    const pronounce = `${tag} Name pronunciation`;
    const row = (application_id: string, question: string, field_type: string, options: unknown, sort_order: number) => ({
      application_id, question, field_type, options, required: true, bucket: "needs_user", sort_order, field_name: `f${sort_order}`,
      answer: null, answer_value: null, answer_source: null, needs_check: false,
    });
    const { error } = await db.from("application_questions").insert([
      // The same select on two forms, with different option values.
      row(x, heard, "select", [{ label: "LinkedIn", value: "11" }, { label: "Website", value: "12" }], 0),
      row(y, heard, "select", [{ label: "Website", value: "w" }, { label: "LinkedIn", value: "li" }], 0),
      row(x, pronounce, "text", null, 1),
      row(z, pronounce, "text", null, 0),
      // Only z asks this: it stays in Missing answers.
      row(z, `${tag} What snack fuels your best ideas?`, "text", null, 1),
    ] as never);
    if (error) throw new Error(error.message);

    const { questions, needs } = await listRepeatQuestions(db, userId);
    const mine = questions.filter((q) => q.question.includes(tag));
    expect(mine.map((q) => [q.question, q.options, q.rows.length])).toEqual([
      [heard, ["LinkedIn", "Website"], 2],
      [pronounce, [], 2],
    ]);
    expect(needs[x]).toHaveLength(2);
    expect(needs[y]).toHaveLength(1);
    expect(needs[z]).toBeNull();

    const result = await answerOnce(db, db, userId, [
      { key: mine[0].key, answer: "LinkedIn" },
      { key: mine[1].key, answer: "MAH-lik" },
    ]);
    expect(result).toEqual({ answered: 4, moved: 2 });
    const { data } = await db.from("application_questions").select("application_id, answer, answer_value").eq("question", heard);
    expect(Object.fromEntries(data!.map((r) => [r.application_id, r.answer_value]))).toEqual({ [x]: "11", [y]: "li" });
    expect([await statusOf(x), await statusOf(y), await statusOf(z)]).toEqual(["queued", "queued", "needs_input"]);
    await expect(answerOnce(db, db, userId, [{ key: mine[0].key, answer: " " }])).rejects.toThrow(/at least one answer/);
  });
});
