import { NextResponse, type NextRequest } from "next/server";
import { createServiceClient } from "@/server/db/service-client";
import { appMailer } from "@/server/integrations/email/app-mail";
import { recordEgress, runWatch } from "@/server/modules/alerts/alerts.service";
import { cronAuthorized } from "@/server/modules/alerts/cron-auth";
import { serverEnv } from "@/shared/env";

// Vercel Hobby runs a function for up to 60 seconds; the check takes a few.
export const maxDuration = 60;

/**
 * The daily health digest, from Vercel's cron (vercel.json): runs the owner's alert checks and always emails the
 * result with the numbers, so a problem is reported even when no Railway worker runs at all. Vercel signs the
 * call with CRON_SECRET; without it set, the route refuses everything.
 */
export async function GET(request: NextRequest) {
  const env = serverEnv();
  if (!env.CRON_SECRET) return NextResponse.json({ error: "CRON_SECRET isn't set" }, { status: 503 });
  if (!cronAuthorized(request.headers.get("authorization"), env.CRON_SECRET)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const db = createServiceClient(env);
  const mailer = appMailer(env);
  const result = await runWatch({ db, digest: true, send: mailer?.send, from: mailer?.from });
  // What this web instance downloaded since it last said (only part of the web app's egress).
  await recordEgress(db, "web");
  return NextResponse.json(result);
}
