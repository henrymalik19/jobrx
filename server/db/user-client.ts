import "server-only";
import { cookies } from "next/headers";
import { after, connection } from "next/server";
import { createServerClient } from "@supabase/ssr";
import { meteredFetch } from "@/shared/egress-meter";
import { serverEnv } from "@/shared/env";
import { recordStatementTimeouts } from "@/server/modules/alerts/alerts.service";
import { createServiceClient } from "./service-client";
import type { Database } from "./database.types";
import type { Db } from "./types";

/**
 * Creates a Supabase client that acts as the signed-in user from the request
 * cookies, so RLS applies. Used by the auth module; pages get it through
 * `ownerContext()` rather than calling this directly.
 */
export async function createUserClient(): Promise<Db> {
  // Session checks compare token expiry to the clock, so they must run per
  // request, never in a prerender pass (Cache Components).
  await connection();
  const env = serverEnv();
  // A read the statement timeout cancels is saved for the owner's alerts, after the response (Vercel's logs
  // are kept about an hour). The service client writes it: the event table has no row rules for users.
  recordStatementTimeouts(() => createServiceClient(env), (task) => {
    try {
      after(task);
    } catch {
      void task();
    }
  });
  const cookieStore = await cookies();
  return createServerClient<Database>(env.SUPABASE_URL, env.SUPABASE_ANON_KEY, {
    // Counts what it downloads (Supabase egress): a big answer is logged.
    global: { fetch: meteredFetch("web") },
    cookies: {
      getAll: () => cookieStore.getAll(),
      setAll: (toSet) => {
        try {
          for (const { name, value, options } of toSet) cookieStore.set(name, value, options);
        } catch {
          // Called from a Server Component, where cookies are read-only.
          // proxy.ts refreshes the session cookies instead.
        }
      },
    },
  });
}
