import "server-only";
import { cache } from "react";
import type { Db } from "@/server/db/types";

/**
 * Whether a user runs the app (role "owner"): what only they see, like Admin and the version in the sidebar.
 * Everyone else is a member.
 *
 * Asked once per page render (the sidebar asks in three places): React's `cache`, scoped to the request.
 *
 * @param db - The user's own client (a user reads their own row).
 */
export const isAdmin = cache(async function isAdmin(db: Db, userId: string): Promise<boolean> {
  const { data } = await db.from("users").select("role").eq("id", userId).maybeSingle();
  return data?.role === "owner";
});
