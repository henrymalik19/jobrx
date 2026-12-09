import type Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { estimateBatchCost } from "@/server/modules/usage/llm-batches";
import { messageJson, readStructured, structuredParams } from "./claude";

const message = (text: string, stop_reason: Anthropic.Message["stop_reason"] = "end_turn") =>
  ({ content: [{ type: "text", text }], stop_reason, stop_details: null }) as unknown as Anthropic.Message;

describe("structuredParams", () => {
  it("caches the system prompt and serializes the same way every time (the batch request key)", () => {
    const request = { system: "rules", user: "posting", schema: z.object({ a: z.string() }), maxTokens: 8000, effort: "medium" as const };
    const params = structuredParams("claude-sonnet-5-5", request);
    expect(params.system).toEqual([{ type: "text", text: "rules", cache_control: { type: "ephemeral" } }]);
    expect(params.output_config.effort).toBe("medium");
    expect(JSON.stringify(params)).toBe(JSON.stringify(structuredParams("claude-sonnet-5-5", request)));
    // The schema goes over the wire; the parse helper doesn't.
    expect(JSON.parse(JSON.stringify(params)).output_config.format).toMatchObject({ type: "json_schema" });
  });
});

describe("messageJson", () => {
  it("reads the JSON text, and says why there is none", () => {
    expect(messageJson(message('{"a":"b"}'))).toEqual({ json: { a: "b" } });
    expect(messageJson(message("not json"))).toEqual({ error: "output was not JSON" });
    expect(messageJson(message("{}", "refusal"))).toEqual({ error: "refused (no category)" });
    expect(messageJson(message('{"a"', "max_tokens"))).toEqual({ error: "hit max_tokens" });
  });
});

describe("estimateBatchCost", () => {
  it("assumes every input token uncached and the whole output budget, at half price", () => {
    const params = structuredParams("claude-sonnet-5-5", { system: "x".repeat(3000), user: "y".repeat(3000), schema: z.object({}), maxTokens: 8000 });
    // 2,000 input tokens × $2 + 8,000 output × $10, per million, halved
    expect(estimateBatchCost("claude-sonnet-5-5", params)).toBeCloseTo((2000 * 2 + 8000 * 10) / 1e6 / 2, 6);
  });
});

describe("readStructured", () => {
  const schema = z.object({ kind: z.enum(["a", "b"]) });
  const read = (text: string, stop?: Anthropic.Message["stop_reason"]) =>
    readStructured({ ...message(text, stop), usage: { input_tokens: 1, output_tokens: 2 } } as unknown as Anthropic.Message, schema, "m");

  it("returns the output, or why there is none, without throwing (usage kept either way)", () => {
    expect(read('{"kind":"a"}').output).toEqual({ kind: "a" });
    expect(read('{"kind":"a","reason":"cut', "max_tokens")).toMatchObject({ output: null, error: "hit max_tokens", usage: { output_tokens: 2 } });
    expect(read('{"kind":"a","reason":"cut')).toMatchObject({ output: null, error: "output was not JSON" });
    expect(read('{"kind":"c"}')).toMatchObject({ output: null, error: "output did not match the schema" });
  });
});
