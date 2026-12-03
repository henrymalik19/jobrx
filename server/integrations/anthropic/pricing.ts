/**
 * Dollars per million tokens for the models this app uses, and what a cache
 * read costs as a share of input. Anthropic list prices, from
 * https://platform.claude.com/docs/en/about-claude/pricing (checked 2026-12-03):
 * cache hits are 0.05× input on Sonnet 5.5 and Opus 5.5, 0.1× on Haiku 5.5.
 */
const PRICES: Record<string, { input: number; output: number; cacheRead: number }> = {
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheRead: 0.1 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.05 },
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.05 },
};

/** The Batch API bills every token, cache reads and writes included, at half price. */
const BATCH_DISCOUNT = 0.5;

/** Token counts from one API response (`response.usage`). */
export type TokenUsage = {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
};

/**
 * Cost of one call in dollars. Cache reads bill at the model's cache-read
 * share of input, cache writes at 1.25× input, and a call made through the
 * Batch API at half of all that. Unknown models are priced as Opus so spend is
 * never under-counted.
 */
export function costUsd(model: string, usage: TokenUsage, opts: { batch?: boolean } = {}): number {
  const p = PRICES[model] ?? PRICES["claude-opus-5-5"];
  const read = usage.cache_read_input_tokens ?? 0;
  const write = usage.cache_creation_input_tokens ?? 0;
  const full =
    (usage.input_tokens * p.input + read * p.input * p.cacheRead + write * p.input * 1.25 + usage.output_tokens * p.output) /
    1_000_000;
  const dollars = opts.batch ? full * BATCH_DISCOUNT : full;
  return Math.round(dollars * 1e6) / 1e6;
}
