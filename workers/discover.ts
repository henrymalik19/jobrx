// Discover worker: pulls every active Greenhouse/Lever/Ashby board into `jobs`.
//   pnpm worker:discover   (reads .env.local locally; Railway variables in production)
// Exits non-zero only when the run itself fails; per-board failures are
// recorded in `runs` and shown on the Health page.
import { createServiceClient } from "@/server/db/service-client";
import { runDiscover } from "@/server/modules/discovery/discovery.service";
import { cleanUpJobs } from "@/server/modules/jobs/job-cleanup";
import { recordStatementTimeouts } from "@/server/modules/alerts/alerts.service";
import { parseWorkerEnv } from "@/shared/env";
import { finishWorker } from "./stages";

async function main() {
  const db = createServiceClient(parseWorkerEnv(process.env));
  recordStatementTimeouts(db);
  const summary = await runDiscover({ db, log: (line) => console.log(line) });
  console.log(JSON.stringify({ ok: true, counts: summary.counts }));
  // Jobs nobody applied to that are gone or old; a failure here never fails the run.
  const cleaned = await cleanUpJobs({ db, log: (line) => console.log(line) }).catch((err) => console.log(`clean up jobs: ${err instanceof Error ? err.message : String(err)}`));
  if (cleaned) console.log(JSON.stringify({ cleanup: { checked: cleaned.checked, gone: cleaned.gone, old: cleaned.old, closed: cleaned.closed } }));
  // The owner's alert check, a backstop for notify's (it emails only when RESEND_API_KEY is set here too).
  await finishWorker(db, { watch: true });
}

main().catch((err) => {
  console.error(JSON.stringify({ ok: false, error: String(err?.message ?? err) }));
  process.exit(1);
});
