// Claude calls sent through the Message Batches API: half price, results within
// 24 hours (usually minutes). A worker wraps its direct caller with a batcher:
// a tagged call (one job, one purpose) is queued and throws BatchPending; the
// run submits the queue at its end, and a later run collects the results first,
// after which the same call returns the batch's output.
//
// Each user, job and purpose is batched at most once (a unique row). When that
// row failed, expired, or no longer matches the request (the profile changed),
// the call goes to Claude directly at the normal price instead.
import { createHash } from "node:crypto";
import Anthropic from "@anthropic-ai/sdk";
import type { Db, Json } from "@/server/db/types";
import { check, unwrap } from "@/server/core/errors";
import { messageJson, structuredParams, type StructuredCall, type StructuredRequest, type StructuredResult } from "@/server/integrations/anthropic/claude";
import { costUsd } from "@/server/integrations/anthropic/pricing";
import { recordUsage } from "./usage.service";

/** Thrown by a batching call whose result isn't in yet: leave this job for a later run. */
export class BatchPending extends Error {
  constructor(
    readonly purpose: string,
    readonly jobId: string,
    /** Its estimated cost when it was queued by this call (0 when an earlier run already counted it). */
    readonly estimate: number,
  ) {
    super(`${purpose} for job ${jobId} is waiting on a Claude batch`);
    this.name = "BatchPending";
  }
}

/** The Message Batches calls a batcher makes; tests pass a fake. */
export type BatchApi = {
  create(requests: Anthropic.Messages.BatchCreateParams.Request[]): Promise<{ id: string }>;
  retrieve(batchId: string): Promise<{ processing_status: "in_progress" | "canceling" | "ended" }>;
  results(batchId: string): AsyncIterable<Anthropic.Messages.MessageBatchIndividualResponse>;
};

/** {@link BatchApi} on the Anthropic SDK (key from ANTHROPIC_API_KEY). */
export function anthropicBatchApi(client: Anthropic = new Anthropic()): BatchApi {
  return {
    create: (requests) => client.messages.batches.create({ requests }),
    retrieve: (batchId) => client.messages.batches.retrieve(batchId),
    results: async function* (batchId) {
      for await (const result of await client.messages.batches.results(batchId)) yield result;
    },
  };
}

/** What collecting finished batches did. */
export type CollectCounts = { succeeded: number; failed: number; cost_usd: number };

/** A run's batcher: wraps direct callers, then submits what they queued and collects what earlier runs sent. */
export type Batcher = {
  /** A caller that batches tagged requests and sends untagged ones (and fallbacks) to `direct`. */
  wrap(direct: StructuredCall, model: string): StructuredCall;
  /** Saves the results of this user's finished batches (recording their cost); call it before preparing. */
  collect(): Promise<CollectCounts>;
  /** Sends this run's queued requests as one batch; call it at the end of the run. */
  submit(): Promise<{ submitted: number; estimate_usd: number }>;
};

/** A queued row older than this was never submitted (the run stopped first): it's asked directly instead. */
const UNSUBMITTED_AFTER_MS = 60 * 60 * 1000;
/** Characters per token for the cost estimate: on the low side, so the estimate runs high. */
const CHARS_PER_TOKEN = 3;

type Params = ReturnType<typeof structuredParams>;
type Queued = { jobId: string; purpose: string; model: string; hash: string; estimate: number; params: Params };

const hashOf = (params: Params) => createHash("sha256").update(JSON.stringify(params)).digest("hex");

/** A high estimate of one batched call: every input token uncached and the whole output budget used, at batch price. */
export function estimateBatchCost(model: string, params: Params): number {
  const chars = params.system.reduce((n, b) => n + b.text.length, 0) + params.messages.reduce((n, m) => n + m.content.length, 0);
  return costUsd(model, { input_tokens: Math.ceil(chars / CHARS_PER_TOKEN), output_tokens: params.max_tokens }, { batch: true });
}

/**
 * Creates the batcher for one user's run.
 *
 * @param deps.db - Service-role client (members only read batch rows).
 */
export function createBatcher(deps: { db: Db; userId: string; api: BatchApi; now?: () => Date; log?: (line: string) => void }): Batcher {
  const { db, userId, api, now = () => new Date(), log = () => {} } = deps;
  const queue = new Map<string, Queued>();

  async function findRow(jobId: string, purpose: string) {
    const res = await db
      .from("llm_batch_requests")
      .select("request_hash, status, output, model")
      .eq("user_id", userId)
      .eq("job_id", jobId)
      .eq("purpose", purpose)
      .maybeSingle();
    check(res, "read batch request");
    return res.data;
  }

  function wrap(direct: StructuredCall, model: string): StructuredCall {
    return async function call<T>(request: StructuredRequest<T>): Promise<StructuredResult<T>> {
      if (!request.tag) return direct(request);
      const { purpose, jobId } = request.tag;
      const params = structuredParams(model, request);
      const hash = hashOf(params);
      const key = `${jobId}:${purpose}`;
      const queued = queue.get(key);
      if (queued) {
        if (queued.hash === hash) throw new BatchPending(purpose, jobId, 0);
        return direct(request);
      }
      const row = await findRow(jobId, purpose);
      if (!row) {
        const estimate = estimateBatchCost(model, params);
        queue.set(key, { jobId, purpose, model, hash, estimate, params });
        throw new BatchPending(purpose, jobId, estimate);
      }
      if (row.request_hash !== hash || row.status === "failed") return direct(request);
      if (row.status !== "succeeded") throw new BatchPending(purpose, jobId, 0);
      const parsed = request.schema.safeParse(row.output);
      if (!parsed.success) return direct(request);
      return { output: parsed.data, model: row.model, usage: { input_tokens: 0, output_tokens: 0 }, batched: true };
    };
  }

  async function submit(): Promise<{ submitted: number; estimate_usd: number }> {
    if (queue.size === 0) return { submitted: 0, estimate_usd: 0 };
    const entries = [...queue.values()];
    queue.clear();
    // Another run may have saved the same job and purpose meanwhile: only rows this run adds are sent.
    const added = unwrap(
      await db
        .from("llm_batch_requests")
        .upsert(
          entries.map((e) => ({
            user_id: userId,
            job_id: e.jobId,
            purpose: e.purpose,
            model: e.model,
            request_hash: e.hash,
            estimated_cost_usd: e.estimate,
          })),
          { onConflict: "user_id,job_id,purpose", ignoreDuplicates: true },
        )
        .select("id, job_id, purpose"),
      "save batch requests",
    );
    if (added.length === 0) return { submitted: 0, estimate_usd: 0 };
    const byKey = new Map(entries.map((e) => [`${e.jobId}:${e.purpose}`, e]));
    const requests = added.map((r) => ({ custom_id: r.id, params: byKey.get(`${r.job_id}:${r.purpose}`)!.params }));
    const ids = added.map((r) => r.id);
    try {
      const batch = await api.create(requests);
      check(await db.from("llm_batch_requests").update({ batch_id: batch.id, status: "submitted" }).in("id", ids), "mark batch submitted");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // Not sent: these jobs are asked directly next time.
      await db.from("llm_batch_requests").update({ status: "failed", error: `submit: ${message}`.slice(0, 500) }).in("id", ids);
      log(`batch submit failed (${ids.length} request(s) will be asked directly): ${message}`);
      return { submitted: 0, estimate_usd: 0 };
    }
    const estimate = added.reduce((n, r) => n + byKey.get(`${r.job_id}:${r.purpose}`)!.estimate, 0);
    return { submitted: ids.length, estimate_usd: Math.round(estimate * 1e6) / 1e6 };
  }

  /** Saves one request's outcome, once: only the run that moves it out of "submitted" records its cost. */
  async function settle(id: string, change: { status: "succeeded" | "failed"; output?: Json; error?: string }): Promise<boolean> {
    const rows = unwrap(
      await db
        .from("llm_batch_requests")
        .update({ status: change.status, output: change.output ?? null, error: change.error?.slice(0, 500) ?? null })
        .eq("id", id)
        .eq("status", "submitted")
        .select("id"),
      "save batch result",
    );
    return rows.length > 0;
  }

  async function collect(): Promise<CollectCounts> {
    const counts: CollectCounts = { succeeded: 0, failed: 0, cost_usd: 0 };
    const stale = new Date(now().getTime() - UNSUBMITTED_AFTER_MS).toISOString();
    check(
      await db
        .from("llm_batch_requests")
        .update({ status: "failed", error: "never submitted" })
        .eq("user_id", userId)
        .eq("status", "queued")
        .lt("created_at", stale),
      "fail unsubmitted batch requests",
    );
    const waiting = unwrap(
      await db.from("llm_batch_requests").select("id, job_id, purpose, model, batch_id").eq("user_id", userId).eq("status", "submitted"),
      "list waiting batch requests",
    );
    const batches = new Map<string, typeof waiting>();
    for (const r of waiting) if (r.batch_id) batches.set(r.batch_id, [...(batches.get(r.batch_id) ?? []), r]);

    for (const [batchId, rows] of batches) {
      try {
        const batch = await api.retrieve(batchId);
        if (batch.processing_status !== "ended") continue;
        const byId = new Map(rows.map((r) => [r.id, r]));
        for await (const item of api.results(batchId)) {
          const row = byId.get(item.custom_id);
          if (!row) continue;
          byId.delete(item.custom_id);
          if (item.result.type !== "succeeded") {
            // Errored, canceled and expired requests aren't billed.
            if (await settle(row.id, { status: "failed", error: item.result.type })) counts.failed++;
            continue;
          }
          const message = item.result.message;
          const read = messageJson(message);
          const ok = "json" in read;
          const settled = await settle(row.id, ok ? { status: "succeeded", output: read.json as Json } : { status: "failed", error: read.error });
          if (!settled) continue;
          counts[ok ? "succeeded" : "failed"]++;
          counts.cost_usd += await recordUsage(db, userId, { purpose: row.purpose, model: row.model, usage: message.usage, jobId: row.job_id, batch: true });
        }
        for (const row of byId.values()) if (await settle(row.id, { status: "failed", error: "missing from the batch results" })) counts.failed++;
      } catch (err) {
        // Left as submitted: the next run tries again.
        log(`batch ${batchId}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    counts.cost_usd = Math.round(counts.cost_usd * 1e6) / 1e6;
    return counts;
  }

  return { wrap, collect, submit };
}
