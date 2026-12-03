// The apply runner reports here a company's refusal for a limit on applications ("a total of 2 jobs over a span
// of 60 days"). The rule goes on the company, which everyone shares and only the server writes; the runner
// pauses you there itself.
import { z } from "zod";
import { ValidationError } from "@/server/core/errors";
import { createServiceClient } from "@/server/db/service-client";
import { saveApplyLimit } from "@/server/modules/companies/apply-limits";
import { serverEnv } from "@/shared/env";
import { runnerUser } from "../auth";

const body = z.object({ applicationId: z.string().uuid(), said: z.string().min(1).max(1000) });

/** Saves the limit the company of the signed-in user's skipped application stated; answers the rule (or null). */
export async function POST(request: Request): Promise<Response> {
  const user = await runnerUser(request);
  if (user instanceof Response) return user;
  const parsed = body.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "bad request" }, { status: 400 });
  try {
    const rule = await saveApplyLimit(createServiceClient(serverEnv()), user.db, user.userId, parsed.data.applicationId, parsed.data.said);
    return Response.json({ rule });
  } catch (err) {
    if (err instanceof ValidationError) return Response.json({ error: err.message }, { status: 409 });
    throw err;
  }
}
