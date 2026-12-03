import "server-only";
import { serverEnv } from "@/shared/env";
import { createServiceClient } from "./service-client";
import type { Db } from "./types";

/**
 * The client that adds to Jobrx's shared catalogs (companies, skills, questions and their aliases) on behalf of a
 * signed-in member. Members only read those tables (RLS), so what a page or action adds there goes through the
 * server, with checked input (see `ensureSkills`, `ensureQuestion`, `insertAlias`). Pass it only to those catalog
 * writers; everything else uses the member's own client.
 */
export function catalogClient(): Db {
  return createServiceClient(serverEnv());
}
