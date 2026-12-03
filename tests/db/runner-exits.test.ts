// The apply runner (workers/apply.ts) started as the desktop app starts it, against the local Supabase: the exit
// codes the app acts on (desktop/src/runner-exit.ts), and the limit of MAX_RUNNERS runners per account.
//   - no saved session: exits SIGNED_OUT_EXIT, so the app asks you to sign in
//   - a saved session but Jobrx unreachable: fails (the app tries again), never "signed out"
//   - MAX_RUNNERS others running: exits TOO_MANY_EXIT and names them
//   - fewer others running (or ones stopped or gone quiet): starts and reports itself under its own id
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { createClient } from "@supabase/supabase-js";
import type { Db } from "@/server/db/types";
import { MAX_RUNNERS, reportRunnerStatus, runnerStatusKey, type RunnerStatus } from "@/server/modules/apply/runner-status";
import { SIGNED_OUT_EXIT, TOO_MANY_EXIT } from "@/workers/runner-messages";
import type {} from "./setup";

const { url: URL, anonKey: ANON, serviceRoleKey: SERVICE } = inject("supabase");
const opts = { auth: { persistSession: false, autoRefreshToken: false } };
const service = createClient(URL, SERVICE, opts) as unknown as Db;

const tag = randomUUID().slice(0, 8);
const email = `runner-exits-${tag}@example.test`;
const password = randomUUID();
let userId = "";
const dirs: string[] = [];

/** A data folder of the runner's own, like the desktop app's, optionally with a saved session (as the app's sign-in leaves it). */
async function dataDir(signedIn: boolean): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), `jobrx-runner-${tag}-`));
  dirs.push(dir);
  if (!signedIn) return dir;
  const file = path.join(dir, "apply-session.json");
  const read = async (): Promise<Record<string, string>> => JSON.parse(await readFile(file, "utf8").catch(() => "{}"));
  const db = createClient(URL, ANON, {
    auth: {
      storageKey: "apply-runner",
      persistSession: true,
      autoRefreshToken: false,
      storage: {
        getItem: async (k: string) => (await read())[k] ?? null,
        setItem: async (k: string, v: string) => writeFile(file, JSON.stringify({ ...(await read()), [k]: v })),
        removeItem: async () => undefined,
      },
    },
  });
  const { error } = await db.auth.signInWithPassword({ email, password });
  if (error) throw error;
  return dir;
}

/**
 * Runs the runner until it exits, or until a line of its log matches `until`: then `whileRunning` is checked (the
 * runner still running) and it's stopped. Its output, exit code and that check's result come back. Nothing it reads
 * points anywhere but the local stack (or a closed port).
 */
function runRunner<T = undefined>(
  dir: string,
  opts: { supabaseUrl?: string; until?: RegExp; whileRunning?: () => Promise<T>; timeoutMs?: number } = {},
): Promise<{ code: number | null; output: string; matched: boolean; seen?: T }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", "workers/apply.ts"], {
      env: {
        ...process.env,
        JOBRX_DESKTOP: "1",
        JOBRX_DATA_DIR: dir,
        SUPABASE_URL: opts.supabaseUrl ?? URL,
        SUPABASE_ANON_KEY: ANON,
        APPLY_APP_URL: "http://127.0.0.1:9",
        APPLY_LINKEDIN: "0",
        JOB_INBOX_PASSWORD: "",
        APPLY_IMAP_USER: "",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    let matched = false;
    let seen: T | undefined;
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`the runner didn't exit in time; it said:\n${output}`));
    }, opts.timeoutMs ?? 45_000);
    const read = (d: Buffer) => {
      output += String(d);
      if (opts.until && !matched && opts.until.test(output)) {
        matched = true;
        // Checked before it's stopped: on Linux the kill is a SIGTERM, and the runner's shutdown then reports
        // itself stopped (on Windows it ends at once).
        void (opts.whileRunning?.() ?? Promise.resolve(undefined)).then(
          (v) => (seen = v),
          (err) => reject(err),
        ).finally(() => child.kill());
      }
    };
    child.stdout.on("data", read);
    child.stderr.on("data", read);
    child.on("error", reject);
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolve({ code, output, matched, seen });
    });
  });
}

/** A report from another runner, seen `secondsAgo` (stopped when `stopped`). */
function otherRunner(name: string, secondsAgo = 0, stopped = false): RunnerStatus {
  const seen = new Date(Date.now() - secondsAgo * 1000).toISOString();
  return { version: "abc", message: "", localChanges: false, startedAt: seen, seenAt: seen, behind: false, stoppedAt: stopped ? seen : null, runnerId: `test-${tag}-${name}`, machine: `${name}-${tag}`, open: [] };
}

const clearRunners = async () => void (await service.from("user_settings").delete().eq("user_id", userId).like("key", "apply_runner%"));

beforeAll(async () => {
  const { data, error } = await service.auth.admin.createUser({ email, password, email_confirm: true });
  if (error) throw error;
  userId = data.user.id;
  const { error: e } = await service.from("users").insert({ id: userId, role: "member" });
  if (e) throw e;
});

afterAll(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
  if (!userId) return;
  await service.from("users").delete().eq("id", userId);
  await service.auth.admin.deleteUser(userId);
});

// Each case starts the runner afresh (tsx compiles it), which takes a few seconds.
describe("apply runner started by the desktop app", { timeout: 60_000 }, () => {
  it("exits as signed out when it has no session, so the app asks you to sign in", async () => {
    const { code, output } = await runRunner(await dataDir(false));
    expect(code, output).toBe(SIGNED_OUT_EXIT);
  });

  it("fails, rather than signing you out, when Jobrx can't be reached", async () => {
    const { code, output } = await runRunner(await dataDir(true), { supabaseUrl: "http://127.0.0.1:9" });
    expect(code, output).not.toBe(SIGNED_OUT_EXIT);
    expect(code, output).toBe(1);
    expect(output).toMatch(/couldn't reach Jobrx/);
  });

  it(`stops at start when ${MAX_RUNNERS} other runners are running, and says which`, async () => {
    await clearRunners();
    const names = Array.from({ length: MAX_RUNNERS }, (_, i) => `busy${i}`);
    for (const name of names) await reportRunnerStatus(service, userId, otherRunner(name));
    try {
      const { code, output } = await runRunner(await dataDir(true));
      expect(code, output).toBe(TOO_MANY_EXIT);
      for (const name of names) expect(output).toContain(`${name}-${tag}`);
    } finally {
      await clearRunners();
    }
  });

  it("starts beside fewer running runners, not counting stopped or quiet ones, and reports itself under its own id", async () => {
    await clearRunners();
    const others = [
      ...Array.from({ length: MAX_RUNNERS - 1 }, (_, i) => otherRunner(`running${i}`)),
      otherRunner("stopped", 30, true),
      otherRunner("quiet", 10 * 60),
    ];
    for (const s of others) await reportRunnerStatus(service, userId, s);
    try {
      const dir = await dataDir(true);
      // Its last line at start comes after it has reported itself.
      const { output, matched, seen } = await runRunner(dir, {
        until: /emailed security codes/,
        whileRunning: async () => {
          const runnerId = (await readFile(path.join(dir, "runner-id"), "utf8")).trim();
          const { data } = await service.from("user_settings").select("value").eq("user_id", userId).eq("key", runnerStatusKey(runnerId)).single();
          return { runnerId, report: data?.value };
        },
      });
      expect(matched, output).toBe(true);
      expect(seen?.report).toMatchObject({ runnerId: seen?.runnerId, stoppedAt: null, open: [] });
    } finally {
      await clearRunners();
    }
  });
});
