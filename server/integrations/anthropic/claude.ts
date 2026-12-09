// Thin wrapper over the Anthropic SDK for structured (JSON) calls. Workers and
// server actions use it through the StructuredCall type, so tests can swap in
// a fake and never call the API.
import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import type { z } from "zod";
import type { TokenUsage } from "./pricing";

/** Model used for scoring and other cheap, high-volume calls. */
export const SCORING_MODEL = "claude-haiku-5-5";
/** Model used for writing: drafted answers and tailored resumes. */
export const DRAFTING_MODEL = "claude-sonnet-5-5";

/** One structured call's result: the parsed output (null when it didn't parse or was refused) plus usage. */
export type StructuredResult<T> = {
  output: T | null;
  model: string;
  usage: TokenUsage;
  /** Why `output` is null, when it is. */
  error?: string;
  /** Came from a Message Batch whose usage was already recorded when its results were collected. */
  batched?: boolean;
};

/** What a structured call needs. */
export type StructuredRequest<T> = {
  system: string;
  user: string;
  schema: z.ZodType<T>;
  maxTokens?: number;
  effort?: "low" | "medium" | "high";
  /** What the call is for and which job, so a batching caller can hold one request per job and purpose. */
  tag?: { purpose: string; jobId: string };
};

/** A structured call: system + user prompt in, schema-shaped JSON out. */
export type StructuredCall = <T>(request: StructuredRequest<T>) => Promise<StructuredResult<T>>;

/**
 * The Messages API request for a structured call. The same body goes to a
 * direct call and into a Message Batch, so both cache the system prompt alike.
 */
export function structuredParams<T>(model: string, { system, user, schema, maxTokens = 4000, effort = "low" }: StructuredRequest<T>) {
  return {
    model,
    max_tokens: maxTokens,
    system: [{ type: "text" as const, text: system, cache_control: { type: "ephemeral" as const } }],
    messages: [{ role: "user" as const, content: user }],
    output_config: { format: zodOutputFormat(schema), effort },
  };
}

/**
 * The JSON a finished structured-output message holds (its text, parsed), or why
 * there is none: refused, cut off at max_tokens, or not JSON. Not schema-checked.
 */
export function messageJson(message: Anthropic.Message): { json: unknown } | { error: string } {
  if (message.stop_reason === "refusal") return { error: `refused (${message.stop_details?.category ?? "no category"})` };
  if (message.stop_reason === "max_tokens") return { error: "hit max_tokens" };
  const text = message.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
  try {
    return { json: JSON.parse(text) };
  } catch {
    return { error: "output was not JSON" };
  }
}

/**
 * Creates a structured caller backed by the Anthropic API (key from
 * ANTHROPIC_API_KEY). The system prompt is marked cacheable so repeated calls
 * with the same instructions and profile pay for it once.
 *
 * @param model - Defaults to {@link SCORING_MODEL}.
 */
export function createClaudeCaller(model: string = SCORING_MODEL, client: Anthropic = new Anthropic()): StructuredCall {
  return async function call<T>(request: StructuredRequest<T>) {
    // Not `messages.parse`: it throws on a reply that isn't JSON (one cut off at max_tokens), losing the usage
    // and failing the caller's whole run instead of this one item.
    const response = await client.messages.create(structuredParams(model, request));
    return readStructured(response, request.schema, model);
  };
}

/** A finished structured-output message as a {@link StructuredResult}: its JSON checked against `schema`, or why not. */
export function readStructured<T>(message: Anthropic.Message, schema: z.ZodType<T>, model: string): StructuredResult<T> {
  const usage: TokenUsage = message.usage;
  const read = messageJson(message);
  if ("error" in read) return { output: null, model, usage, error: read.error };
  const parsed = schema.safeParse(read.json);
  return parsed.success ? { output: parsed.data, model, usage } : { output: null, model, usage, error: "output did not match the schema" };
}
