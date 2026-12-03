// The apply runner reports here a LinkedIn posting it found no longer accepting applications. Your application
// there is expired (if the runner hasn't already); the job, which everyone shares, is marked closed only when the
// server's own look at the posting agrees, never on one person's word.
import { z } from "zod";
import { ValidationError } from "@/server/core/errors";
import { createServiceClient } from "@/server/db/service-client";
import { markPostingClosed } from "@/server/modules/apply/posting-closed";
import { serverEnv } from "@/shared/env";
import { runnerUser } from "../auth";

const body = z.object({ applicationId: z.string().uuid() });

/** Expires the signed-in user's application and checks the posting; answers what changed. */
export async function POST(request: Request): Promise<Response> {
  const user = await runnerUser(request);
  if (user instanceof Response) return user;
  const parsed = body.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "bad request" }, { status: 400 });
  try {
    const result = await markPostingClosed(user.db, createServiceClient(serverEnv()), user.userId, parsed.data.applicationId);
    return Response.json(result);
  } catch (err) {
    if (err instanceof ValidationError) return Response.json({ error: err.message }, { status: 409 });
    throw err;
  }
}
