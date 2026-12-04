import type { Db, Insert } from "@/server/db/types";
import { check, unwrap } from "@/server/core/errors";

/** Records one LLM call. */
export async function insertUsage(
  db: Db,
  row: Pick<Insert<"llm_calls">, "user_id" | "purpose" | "model" | "input_tokens" | "output_tokens" | "cache_read_tokens" | "cache_write_tokens" | "cost_usd" | "job_id" | "batch">,
): Promise<void> {
  check(await db.from("llm_calls").insert(row), "record llm usage");
}

/** A user's total LLM spend (dollars) since a time, paged past the 1,000-row limit. */
export async function spendSince(db: Db, userId: string, since: Date): Promise<number> {
  let total = 0;
  for (let from = 0; ; from += 1000) {
    const rows = unwrap(
      await db
        .from("llm_calls")
        .select("cost_usd")
        .eq("user_id", userId)
        .gte("created_at", since.toISOString())
        .order("id")
        .range(from, from + 999),
      "sum llm spend",
    );
    for (const r of rows) total += Number(r.cost_usd);
    if (rows.length < 1000) return total;
  }
}

/** Each LLM call's purpose, job and cost since a time, paged past the 1,000-row limit. */
export async function spendRowsSince(db: Db, userId: string, since: Date): Promise<{ purpose: string; job_id: string | null; cost_usd: number }[]> {
  const out: { purpose: string; job_id: string | null; cost_usd: number }[] = [];
  for (let from = 0; ; from += 1000) {
    const rows = unwrap(
      await db
        .from("llm_calls")
        .select("purpose, job_id, cost_usd")
        .eq("user_id", userId)
        .gte("created_at", since.toISOString())
        .order("id")
        .range(from, from + 999),
      "list llm spend",
    );
    for (const r of rows) out.push({ purpose: r.purpose, job_id: r.job_id, cost_usd: Number(r.cost_usd) });
    if (rows.length < 1000) return out;
  }
}

/** What a user's Claude batch requests still waiting on results are expected to cost (dollars). */
export async function waitingBatchCost(db: Db, userId: string): Promise<number> {
  const rows = unwrap(
    await db.from("llm_batch_requests").select("estimated_cost_usd").eq("user_id", userId).in("status", ["queued", "submitted"]),
    "sum waiting batch requests",
  );
  return rows.reduce((sum, r) => sum + Number(r.estimated_cost_usd), 0);
}
