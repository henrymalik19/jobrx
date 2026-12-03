// worker_runs retention against a local Supabase (pruneRuns, called at the end of each discovery run):
//   - a checked board's runs past RUN_RETENTION.boardDays are deleted; a board not checked keeps its old runs
//   - samples past sampleDays are cleared, newer ones kept
//   - per-user worker runs past userDays are deleted, except notify runs that sent a digest
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { createClient } from "@supabase/supabase-js";
import type { Database } from "@/server/db/database.types";
import { pruneRuns, RUN_RETENTION } from "@/server/modules/runs/runs.service";
import type {} from "./setup";
import { testUser } from "./users";

const { url: URL, serviceRoleKey: SERVICE } = inject("supabase");
const db = createClient<Database>(URL, SERVICE, { auth: { persistSession: false, autoRefreshToken: false } });

const tag = randomUUID().slice(0, 8);
const checked = `greenhouse:prune-${tag}-a`;
const unchecked = `greenhouse:prune-${tag}-b`;
const now = new Date();
const daysAgo = (d: number) => new Date(now.getTime() - d * 86_400_000).toISOString();
const sample = [{ title: "Designer", company: `Prune ${tag}`, reason: "title" }];

let userId = "";
let cleanupUser = async () => {};
const ids: Record<string, string> = {};

async function run(name: string, row: Database["public"]["Tables"]["worker_runs"]["Insert"]) {
  const { data, error } = await db.from("worker_runs").insert({ ok: true, finished_at: row.started_at, ...row }).select("id").single();
  if (error) throw error;
  ids[name] = data.id;
}

async function exists(name: string): Promise<{ samples: unknown } | null> {
  const { data } = await db.from("worker_runs").select("samples").eq("id", ids[name]).maybeSingle();
  return data;
}

beforeAll(async () => {
  ({ id: userId, cleanup: cleanupUser } = await testUser(db));
  const old = RUN_RETENTION.boardDays + 1;
  await run("checkedOld", { worker: "discover", source: checked, started_at: daysAgo(old), samples: sample });
  await run("checkedMid", { worker: "discover", source: checked, started_at: daysAgo(RUN_RETENTION.sampleDays + 1), samples: sample });
  await run("checkedNew", { worker: "discover", source: checked, started_at: daysAgo(0.5), samples: sample });
  await run("uncheckedOld", { worker: "discover", source: unchecked, started_at: daysAgo(old), samples: sample });
  const stale = RUN_RETENTION.userDays + 1;
  await run("matchOld", { worker: "match", user_id: userId, started_at: daysAgo(stale), counts: { scored: 0 } });
  await run("matchNew", { worker: "match", user_id: userId, started_at: daysAgo(1), counts: { scored: 0 } });
  await run("notifySent", { worker: "notify", user_id: userId, started_at: daysAgo(stale), counts: { sent: 1 } });
  await run("notifyQuiet", { worker: "notify", user_id: userId, started_at: daysAgo(stale), counts: { sent: 0, not_yet: 1 } });
});

afterAll(async () => {
  await db.from("worker_runs").delete().in("id", Object.values(ids));
  await cleanupUser();
});

describe("pruneRuns", () => {
  it("trims old board runs, old samples and old per-user runs, keeping what Health and the digest need", async () => {
    const result = await pruneRuns(db, now, [checked]);
    expect(result.boardRuns).toBe(1);
    expect(result.samples).toBe(1);
    expect(result.userRuns).toBeGreaterThanOrEqual(2);

    expect(await exists("checkedOld")).toBeNull();
    expect(await exists("checkedMid")).toEqual({ samples: null });
    expect(await exists("checkedNew")).toEqual({ samples: sample });
    // Not checked this run (e.g. paused): its last run stays for Health.
    expect(await exists("uncheckedOld")).toEqual({ samples: sample });

    expect(await exists("matchOld")).toBeNull();
    expect(await exists("matchNew")).not.toBeNull();
    expect(await exists("notifySent")).not.toBeNull();
    expect(await exists("notifyQuiet")).toBeNull();
  });
});
