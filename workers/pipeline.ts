// Pipeline worker, for running by hand: discover, then for every user
// match → prepare → track_email → notify, in one process. In production each of these is
// its own Railway service.
//   pnpm worker:pipeline   (reads .env.local locally; Railway variables in production)
// Matching and prepare need ANTHROPIC_API_KEY, notify needs RESEND_API_KEY (or JOB_INBOX_PASSWORD for SMTP);
// a stage whose variable is missing is skipped with a log line. Exits non-zero
// when discovery fails as a whole or any stage fails for a user; per-board and
// per-job failures are recorded and shown on Health.
import { createServiceClient } from "@/server/db/service-client";
import { runDiscover } from "@/server/modules/discovery/discovery.service";
import { cleanUpJobs } from "@/server/modules/jobs/job-cleanup";
import { parseWorkerEnv } from "@/shared/env";
import { match, notify, prepare, runStages, trackEmail } from "./stages";

async function main() {
  const db = createServiceClient(parseWorkerEnv(process.env));
  const discovered = await runDiscover({ db, log: (line) => console.log(line) });
  console.log(JSON.stringify({ stage: "discover", ok: true, counts: discovered.counts }));
  const cleaned = await cleanUpJobs({ db, log: (line) => console.log(line) }).catch((err) => console.log(`clean up jobs: ${err instanceof Error ? err.message : String(err)}`));
  if (cleaned) console.log(JSON.stringify({ stage: "cleanup", checked: cleaned.checked, gone: cleaned.gone, old: cleaned.old, closed: cleaned.closed }));
  if (!(await runStages(db, [match, prepare(), trackEmail, notify]))) process.exitCode = 1;
}

main().catch((err) => {
  console.error(JSON.stringify({ ok: false, error: String(err?.message ?? err) }));
  process.exit(1);
});
