// An in-memory Message Batches API for tests: batches stay in progress until `finish` ends them, and each
// request's result comes from `answer` (the request's system and user text in, a result out).
import type Anthropic from "@anthropic-ai/sdk";
import type { BatchApi } from "@/server/modules/usage/llm-batches";

type Request = Anthropic.Messages.BatchCreateParams.Request;
type Result = Anthropic.Messages.MessageBatchIndividualResponse["result"];

export const BATCH_USAGE = { input_tokens: 1000, output_tokens: 500, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };

/** A succeeded result whose text is `output` as JSON. */
export function succeeded(model: string, output: unknown, stop_reason: Anthropic.Message["stop_reason"] = "end_turn"): Result {
  const message = {
    id: "msg_test",
    type: "message",
    role: "assistant",
    model,
    content: [{ type: "text", text: JSON.stringify(output), citations: null }],
    stop_reason,
    stop_sequence: null,
    stop_details: null,
    usage: BATCH_USAGE,
  };
  return { type: "succeeded", message: message as unknown as Anthropic.Message };
}

export function fakeBatchApi(answer: (request: { system: string; user: string; model: string }) => Result) {
  const batches = new Map<string, { requests: Request[]; ended: boolean }>();
  let failCreate = false;
  const api: BatchApi = {
    async create(requests) {
      if (failCreate) throw new Error("batch create failed (test)");
      const id = `msgbatch_test_${batches.size + 1}`;
      batches.set(id, { requests, ended: false });
      return { id };
    },
    async retrieve(id) {
      return { processing_status: batches.get(id)?.ended ? "ended" : "in_progress" };
    },
    async *results(id) {
      for (const r of batches.get(id)?.requests ?? []) {
        const system = (r.params.system as { text: string }[]).map((b) => b.text).join("");
        const user = String(r.params.messages[0].content);
        yield { custom_id: r.custom_id, result: answer({ system, user, model: r.params.model }) };
      }
    },
  };
  return {
    api,
    batches,
    /** Ends every batch sent so far. */
    finish: () => batches.forEach((b) => (b.ended = true)),
    failNextCreates: (fail: boolean) => (failCreate = fail),
  };
}
