// Match worker: for every user, scores open jobs from boards they follow that
// they have no match for yet. Railway runs it every 15 minutes (match
// service); the pipeline also chains it.
//   pnpm worker:match   (reads .env.local locally; Railway variables in production)
import { createServiceClient } from "@/server/db/service-client";
import { parseWorkerEnv } from "@/shared/env";
import { match, runStages } from "./stages";
import { warmWeb, webAppToWarm } from "./warm-web";

async function main() {
  // Wakes the web app while this runs (see warm-web.ts); finished or given up within 5 seconds.
  const warming = warmWeb(webAppToWarm(process.env));
  const db = createServiceClient(parseWorkerEnv(process.env));
  if (!(await runStages(db, [match]))) process.exitCode = 1;
  await warming;
}

main().catch((err) => {
  console.error(JSON.stringify({ ok: false, error: String(err?.message ?? err) }));
  process.exit(1);
});
