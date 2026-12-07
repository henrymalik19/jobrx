// The apply runner asks here, just before it fills a form, for the application's resume to be made again when
// it's missing or out of date with your profile: Approve doesn't wait for that Claude call. It runs on the
// user's computer with only their session, so the call happens on the server, as that user (see ../auth).
import { z } from "zod";
import { ValidationError } from "@/server/core/errors";
import { createClaudeCaller, DRAFTING_MODEL } from "@/server/integrations/anthropic/claude";
import { ensureResume } from "@/server/modules/prepare/prepare.service";
import { runnerUser } from "../auth";

/** One tailoring call and the PDF it renders. */
export const maxDuration = 120;

const body = z.object({ applicationId: z.string().uuid() });

/** Brings the signed-in user's application resume up to date; answers how it was made, or null when it was. */
export async function POST(request: Request): Promise<Response> {
  const user = await runnerUser(request);
  if (user instanceof Response) return user;
  const parsed = body.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "bad request" }, { status: 400 });
  try {
    const made = await ensureResume({ db: user.db, userId: user.userId, call: createClaudeCaller(DRAFTING_MODEL) }, parsed.data.applicationId);
    return Response.json({ made });
  } catch (err) {
    if (err instanceof ValidationError) return Response.json({ error: err.message }, { status: 409 });
    throw err;
  }
}
