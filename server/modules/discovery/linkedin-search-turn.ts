// Whose turn it is to search LinkedIn: one search every 6 hours for a person, by whichever of their runners is free
// first (signed in to LinkedIn, nothing on LinkedIn open, not paused). The time of the last search is kept in the
// database (user setting linkedin_search), and a runner takes the next one by moving it on only if no other runner
// has since, so two runners never search at once. One that can't search (signed out, a security check) puts the
// time back, so another runner can.
import { z } from "zod";
import type { Db } from "@/server/db/types";
import { check, unwrap } from "@/server/core/errors";

/** The user setting that holds it. */
export const LINKEDIN_SEARCH_KEY = "linkedin_search";
/** How often LinkedIn is searched for new Easy Apply jobs: as often as discovery checks the boards. */
export const LINKEDIN_SEARCH_MS = 6 * 60 * 60_000;

const turnSchema = z.object({ lastSearch: z.string().nullable(), by: z.string().nullable().optional() });
/** The last search: when (null: never, or "search now") and by which runner. */
export type LinkedInSearchTurn = z.infer<typeof turnSchema>;

/** The last search, as runners have said. */
export async function lastLinkedInSearch(db: Db, userId: string): Promise<LinkedInSearchTurn> {
  const res = await db.from("user_settings").select("value").eq("user_id", userId).eq("key", LINKEDIN_SEARCH_KEY).maybeSingle();
  if (res.error) unwrap(res, "read linkedin search");
  const parsed = turnSchema.safeParse(res.data?.value);
  return parsed.success ? parsed.data : { lastSearch: null };
}

/** Whether a search is due: never searched, or 6 hours since the last. */
export const searchDue = (turn: LinkedInSearchTurn, now: Date) =>
  !turn.lastSearch || now.getTime() - Date.parse(turn.lastSearch) > LINKEDIN_SEARCH_MS;

/**
 * Takes the next search for this runner: sets the last search to now, only if it's still what this runner read
 * (`seen`), so of two runners asking at once one gets it.
 *
 * @returns Whether this runner got it.
 */
export async function claimLinkedInSearch(db: Db, userId: string, runnerId: string, seen: LinkedInSearchTurn, now: Date): Promise<boolean> {
  const value = { lastSearch: now.toISOString(), by: runnerId };
  const existing = await db.from("user_settings").select("key").eq("user_id", userId).eq("key", LINKEDIN_SEARCH_KEY).maybeSingle();
  if (existing.error) unwrap(existing, "read linkedin search");
  if (!existing.data) {
    // Never searched: the first runner to write the row gets it.
    const rows = unwrap(
      await db.from("user_settings").upsert({ user_id: userId, key: LINKEDIN_SEARCH_KEY, value }, { onConflict: "user_id,key", ignoreDuplicates: true }).select("key"),
      "take linkedin search",
    );
    return rows.length > 0;
  }
  let update = db.from("user_settings").update({ value }).eq("user_id", userId).eq("key", LINKEDIN_SEARCH_KEY);
  update = seen.lastSearch ? update.eq("value->>lastSearch", seen.lastSearch) : update.is("value->>lastSearch", null);
  return unwrap(await update.select("key"), "take linkedin search").length > 0;
}

/** Sets the last search outright: put back when a search couldn't run, or moved to search again sooner. */
export async function setLinkedInSearch(db: Db, userId: string, lastSearch: string | null, by: string | null = null): Promise<void> {
  check(
    await db.from("user_settings").upsert({ user_id: userId, key: LINKEDIN_SEARCH_KEY, value: { lastSearch, by } }, { onConflict: "user_id,key" }),
    "save linkedin search",
  );
}
