// The Message Batch caller against a local Supabase and a fake batch API:
//   - an expired or errored request is asked directly next time (normal price), never sent again
//   - a batch that can't be submitted releases its estimate and is asked directly
//   - two runs queuing the same job and purpose send it once
//   - a request that no longer matches (the profile changed) is asked directly, not resubmitted
//   - a result that doesn't match the schema, or a refusal, is asked directly; the refusal's cost is still recorded
//   - a queued row a run never submitted is released after an hour
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { createClient } from "@supabase/supabase-js";
import { z } from "zod";
import type { Db } from "@/server/db/types";
import type { StructuredCall } from "@/server/integrations/anthropic/claude";
import { BatchPending, createBatcher } from "@/server/modules/usage/llm-batches";
import { getMonthlySpend } from "@/server/modules/usage/usage.service";
import { fakeBatchApi, succeeded } from "./fake-batch-api";
import type {} from "./setup";
import { testUser } from "./users";

const { url: URL, serviceRoleKey: SERVICE } = inject("supabase");
const db = createClient(URL, SERVICE, { auth: { persistSession: false } }) as unknown as Db;

const tag = randomUUID().slice(0, 8);
const MODEL = "claude-sonnet-5-5";
const schema = z.object({ answer: z.string() });
let userId = "";
let cleanupUser = async () => {};
let companyId = "";
const jobIds: string[] = [];

let direct = 0;
const directCall: StructuredCall = async () => {
  direct++;
  return { output: { answer: "direct" } as never, model: MODEL, usage: { input_tokens: 10, output_tokens: 10 } };
};

async function newJob(): Promise<string> {
  const n = jobIds.length;
  const { data } = await db
    .from("jobs")
    .insert({ company_id: companyId, company_name: `BatchCo ${tag}`, source: "greenhouse", external_id: `${tag}:${n}`, url: `https://example.test/${tag}/${n}`, title: `Batch ${n}`, dedup_key: `${tag}-batch-${n}` })
    .select("id")
    .single();
  jobIds.push(data!.id);
  return data!.id;
}

/** Calls through a batcher, returning the output or "pending". */
async function ask(call: StructuredCall, jobId: string, user = "question"): Promise<string> {
  try {
    const res = await call({ system: "You answer.", user, schema, tag: { purpose: "draft", jobId } });
    return res.output?.answer ?? `null: ${res.error}`;
  } catch (err) {
    if (err instanceof BatchPending) return "pending";
    throw err;
  }
}

const row = async (jobId: string) =>
  (await db.from("llm_batch_requests").select("status, error, batch_id").eq("job_id", jobId).single()).data;

beforeAll(async () => {
  ({ id: userId, cleanup: cleanupUser } = await testUser(db));
  const { data: company } = await db.from("companies").insert({ name: `BatchCo ${tag}`, ats: "greenhouse", board_token: `batch${tag}` }).select("id").single();
  companyId = company!.id;
});

afterAll(async () => {
  await db.from("llm_calls").delete().in("job_id", jobIds);
  await db.from("jobs").delete().in("id", jobIds); // batch requests cascade
  await db.from("companies").delete().eq("id", companyId);
  await cleanupUser();
});

describe("Message Batch caller", () => {
  it("asks an expired request directly next time, and never sends it again", async () => {
    const jobId = await newJob();
    const fake = fakeBatchApi(() => ({ type: "expired" }));
    const run1 = createBatcher({ db, userId, api: fake.api });
    expect(await ask(run1.wrap(directCall, MODEL), jobId)).toBe("pending");
    expect((await run1.submit()).submitted).toBe(1);

    fake.finish();
    const run2 = createBatcher({ db, userId, api: fake.api });
    expect(await run2.collect()).toMatchObject({ failed: 1, cost_usd: 0 });
    expect(await row(jobId)).toMatchObject({ status: "failed", error: "expired" });
    const before = direct;
    expect(await ask(run2.wrap(directCall, MODEL), jobId)).toBe("direct");
    expect(direct).toBe(before + 1);
    expect((await run2.submit()).submitted).toBe(0);
  });

  it("releases the estimate and asks directly when the batch can't be submitted", async () => {
    const jobId = await newJob();
    const fake = fakeBatchApi(() => ({ type: "expired" }));
    fake.failNextCreates(true);
    const spentBefore = (await getMonthlySpend(db, userId, new Date())).spent;
    const run1 = createBatcher({ db, userId, api: fake.api });
    expect(await ask(run1.wrap(directCall, MODEL), jobId)).toBe("pending");
    expect((await run1.submit()).submitted).toBe(0);
    expect(await row(jobId)).toMatchObject({ status: "failed", batch_id: null });
    expect((await getMonthlySpend(db, userId, new Date())).spent).toBeCloseTo(spentBefore, 6);
    expect(await ask(createBatcher({ db, userId, api: fake.api }).wrap(directCall, MODEL), jobId)).toBe("direct");
  });

  it("sends a job and purpose once when two runs queue it", async () => {
    const jobId = await newJob();
    const fake = fakeBatchApi(({ model }) => succeeded(model, { answer: "batched" }));
    const [a, b] = [createBatcher({ db, userId, api: fake.api }), createBatcher({ db, userId, api: fake.api })];
    expect(await ask(a.wrap(directCall, MODEL), jobId)).toBe("pending");
    expect(await ask(b.wrap(directCall, MODEL), jobId)).toBe("pending");
    expect((await a.submit()).submitted).toBe(1);
    expect((await b.submit()).submitted).toBe(0);
    expect(fake.batches.size).toBe(1);

    // Collected by two runs at once: its cost is recorded once.
    fake.finish();
    const [c, d] = [createBatcher({ db, userId, api: fake.api }), createBatcher({ db, userId, api: fake.api })];
    const got = await Promise.all([c.collect(), d.collect()]);
    expect(got[0].succeeded + got[1].succeeded).toBe(1);
    expect((await db.from("llm_calls").select("id").eq("job_id", jobId)).data).toHaveLength(1);
    expect(await ask(c.wrap(directCall, MODEL), jobId)).toBe("batched");

    // A different request for the same job and purpose (the profile changed) goes directly, not into a new batch.
    expect(await ask(c.wrap(directCall, MODEL), jobId, "a changed question")).toBe("direct");
    expect((await c.submit()).submitted).toBe(0);
  });

  it("asks directly when the result doesn't match the schema or was refused, recording what the refusal cost", async () => {
    const [bad, refused] = [await newJob(), await newJob()];
    const fake = fakeBatchApi(({ model, user }) =>
      user === "refuse" ? succeeded(model, {}, "refusal") : succeeded(model, { wrong: true }),
    );
    const run1 = createBatcher({ db, userId, api: fake.api });
    const call1 = run1.wrap(directCall, MODEL);
    expect(await ask(call1, bad)).toBe("pending");
    expect(await ask(call1, refused, "refuse")).toBe("pending");
    expect((await run1.submit()).submitted).toBe(2);

    fake.finish();
    const run2 = createBatcher({ db, userId, api: fake.api });
    expect(await run2.collect()).toMatchObject({ succeeded: 1, failed: 1 });
    expect(await row(refused)).toMatchObject({ status: "failed", error: "refused (no category)" });
    expect((await db.from("llm_calls").select("batch").eq("job_id", refused)).data).toEqual([{ batch: true }]);
    const call2 = run2.wrap(directCall, MODEL);
    expect(await ask(call2, bad)).toBe("direct");
    expect(await ask(call2, refused, "refuse")).toBe("direct");
  });

  it("releases a queued request a run never submitted, after an hour", async () => {
    const jobId = await newJob();
    await db.from("llm_batch_requests").insert({
      user_id: userId, job_id: jobId, purpose: "draft", model: MODEL, request_hash: "x", estimated_cost_usd: 0.01,
      created_at: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
    });
    await createBatcher({ db, userId, api: fakeBatchApi(() => ({ type: "expired" })).api }).collect();
    expect(await row(jobId)).toMatchObject({ status: "failed", error: "never submitted" });
  });
});
