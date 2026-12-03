// A LinkedIn posting the apply runner found no longer accepting applications. Discovery marks a job closed when
// it leaves its board, but nothing re-reads LinkedIn postings, so the runner reports it. One person's report
// only expires their own application; the job (shared by everyone) is marked closed only when the server's own
// look at the posting says so, and then discovery's next run expires every other unsent application to it.
import type { Db } from "@/server/db/types";
import { unwrap, ValidationError } from "@/server/core/errors";
import { IllegalTransitionError, transition } from "@/server/modules/applications/applications.repository";

/** What the server's own look at a posting says. */
export type PostingState = "closed" | "open" | "unknown";
/** Looks at a LinkedIn posting by its job id. */
export type PostingCheck = (externalId: string) => Promise<PostingState>;

/** Statuses of an application not sent yet: a closed posting expires them. */
const NOT_SENT = ["queued", "needs_input", "manual", "approved"];
/** The words LinkedIn shows on a posting that stopped taking applications. */
const CLOSED_TEXT = /no longer accepting applications/i;

/**
 * Looks at a LinkedIn posting's public page (the one shown signed out). Closed only when the page itself says
 * so; anything else (blocked, rate-limited, gone) is unknown, so a job is never closed on a guess.
 */
export async function checkLinkedInPosting(externalId: string, fetchImpl: typeof fetch = fetch): Promise<PostingState> {
  if (!/^\d{5,20}$/.test(externalId)) return "unknown";
  try {
    const res = await fetchImpl(`https://www.linkedin.com/jobs-guest/jobs/api/jobPosting/${externalId}`, {
      headers: { accept: "text/html" },
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status !== 200) return "unknown";
    const html = (await res.text()).slice(0, 500_000);
    return CLOSED_TEXT.test(html) ? "closed" : "open";
  } catch {
    return "unknown";
  }
}

/**
 * The runner found one of your applications' LinkedIn posting closed: your application is expired if it wasn't
 * sent (the runner usually has already), and the job is marked closed, once, if the server's own check agrees.
 *
 * @param userDb - Your own client: the application must be yours, and only yours changes.
 * @param serviceDb - The service-role client, which can write jobs.
 * @returns Whether your application was expired now, and whether the job was marked closed now.
 * @throws {@link ValidationError} when the application isn't yours, or its job isn't from LinkedIn.
 */
export async function markPostingClosed(
  userDb: Db,
  serviceDb: Db,
  userId: string,
  applicationId: string,
  checkPosting: PostingCheck = checkLinkedInPosting,
  now = new Date(),
): Promise<{ expired: boolean; closed: boolean }> {
  const { data, error } = await userDb
    .from("applications")
    .select("status, job_id, jobs!inner(source, external_id, closed_at)")
    .eq("id", applicationId)
    .eq("user_id", userId)
    .maybeSingle();
  if (error) throw new Error(`read application: ${error.message}`);
  const app = data as unknown as { status: string; job_id: string; jobs: { source: string; external_id: string; closed_at: string | null } } | null;
  if (!app) throw new ValidationError("No such application.");
  // Only LinkedIn's: other postings are re-read by discovery, which knows when they close.
  if (app.jobs.source !== "linkedin") throw new ValidationError("Only a LinkedIn posting is marked closed this way.");

  let expired = false;
  if (NOT_SENT.includes(app.status)) {
    try {
      await transition(userDb, applicationId, "expired", "system:posting_closed", { reason: "The posting is no longer accepting applications." });
      expired = true;
    } catch (err) {
      if (!(err instanceof IllegalTransitionError)) throw err;
    }
  }

  if (app.jobs.closed_at || (await checkPosting(app.jobs.external_id)) !== "closed") return { expired, closed: false };
  const rows = unwrap(
    await serviceDb.from("jobs").update({ closed_at: now.toISOString() }).eq("id", app.job_id).is("closed_at", null).select("id"),
    "mark job closed",
  );
  return { expired, closed: rows.length > 0 };
}
