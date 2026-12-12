import { connection } from "next/server";
import { Suspense } from "react";

/**
 * Keeps the server function that renders the app's pages warm: the Railway workers open it as they start (one of
 * them every 5 minutes), so the first page you open after a quiet spell doesn't wait seconds for it to start up.
 * It's a page, not an API route, because Vercel runs pages and API routes in separate functions. It shows nothing
 * and reads nothing; anyone may open it.
 */
export default function WarmPage() {
  return (
    <Suspense>
      <Awake />
    </Suspense>
  );
}

/** Rendered per request, like the signed-in pages' content, so opening the page runs the function. */
async function Awake() {
  await connection();
  return null;
}
