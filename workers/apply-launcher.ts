// `pnpm worker:apply`: runs the apply runner, and runs it again when it exits to update itself (it pulled
// newer code, or the folder's code moved on, while nothing was open). Any other exit, Ctrl+C included, ends
// here too. This file is loaded once, so a change to it needs a manual restart.
import { spawn } from "node:child_process";
import { afterRunnerExit, MAX_RESTARTS } from "./launcher-restarts";

const ARGS = ["--env-file-if-exists=.env.local", "--env-file-if-exists=.env.apply", "--import", "tsx", "workers/apply.ts"];

const restarts: number[] = [];

function start() {
  const child = spawn(process.execPath, ARGS, { stdio: "inherit", env: { ...process.env, APPLY_SUPERVISED: "1" } });
  child.on("exit", (code, signal) => {
    const step = afterRunnerExit(code, signal, restarts, Date.now());
    if (step.kind === "exit") process.exit(step.code);
    if (step.kind === "too_many") {
      console.error(`${new Date().toISOString()} the apply runner restarted ${MAX_RESTARTS} times in 10 minutes; stopping (start it again with pnpm worker:apply)`);
      process.exit(1);
    }
    console.log(`${new Date().toISOString()} restarting the apply runner on the new code`);
    start();
  });
}

// Ctrl+C reaches the runner too, which stops by itself (handing back what's open); this only waits for it.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"] as const) process.on(signal, () => undefined);
start();
