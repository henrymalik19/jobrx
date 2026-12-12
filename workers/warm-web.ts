// Wakes the web app's server function (app/warm, a blank page). The match, prepare and notify workers each start
// every 15 minutes, 5 minutes apart, so between them the web app is called every 5 minutes and stays warm.

/** Where the web app is: production's site when Railway runs the worker in production, else nowhere. */
export function webAppToWarm(env: Record<string, string | undefined>): string | null {
  return env.RAILWAY_ENVIRONMENT_NAME === "production" ? "https://jobrx.ai" : null;
}

/**
 * Opens the web app's warm-up page to the end; never throws and gives up after 5 seconds, so a worker never
 * waits on it or fails because of it.
 */
export async function warmWeb(url: string | null, fetcher: typeof fetch = fetch): Promise<void> {
  if (!url) return;
  try {
    const signal = AbortSignal.timeout(5_000);
    const res = await fetcher(`${url}/warm`, { signal, cache: "no-store" });
    // The page streams its per-request part after the cached shell; reading to the end waits for the function.
    await res.text();
  } catch {
    // The web app being slow or down is the alerts' business, not this worker's.
  }
}
