// The apply runner sends here what its LinkedIn people searches found for a sent application (or a company picked
// to meet a recruiter at, recruiters.ts); Claude picks the
// likely hiring manager and a recruiter, and they're saved for you to reach (nothing is sent).
import { z } from "zod";
import { ValidationError } from "@/server/core/errors";
import { createClaudeCaller, SCORING_MODEL } from "@/server/integrations/anthropic/claude";
import { savePeople } from "@/server/modules/outreach/linkedin-outreach";
import { saveRecruiter } from "@/server/modules/outreach/recruiters";
import { runnerUser } from "../auth";

const body = z.object({
  // A sent application's people, or a recruiter at a company picked to meet one at.
  applicationId: z.string().uuid().optional(),
  targetId: z.string().uuid().optional(),
  results: z.array(z.object({ role: z.enum(["hiring_manager", "recruiter"]), url: z.string().max(500), text: z.string().max(2000) })).max(40),
});

/** Saves who to reach for the application; answers how many were saved. */
export async function POST(request: Request): Promise<Response> {
  const user = await runnerUser(request);
  if (user instanceof Response) return user;
  const parsed = body.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "bad request" }, { status: 400 });
  try {
    const deps = { db: user.db, userId: user.userId, call: createClaudeCaller(SCORING_MODEL) };
    const { applicationId, targetId, results } = parsed.data;
    if (applicationId) return Response.json({ saved: (await savePeople(deps, applicationId, results)).length });
    if (targetId) return Response.json({ saved: (await saveRecruiter(deps, targetId, results)) ? 1 : 0 });
    return Response.json({ error: "bad request" }, { status: 400 });
  } catch (err) {
    if (err instanceof ValidationError) return Response.json({ error: err.message }, { status: 409 });
    throw err;
  }
}
