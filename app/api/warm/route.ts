import { connection } from "next/server";

/**
 * Keeps the web app's server function warm: the Railway workers call it as they start (one of them every 5
 * minutes), so the first page you open after a quiet spell doesn't wait seconds for the function to start up.
 * It reads nothing and answers nothing; anyone may call it.
 */
export async function GET() {
  // Answered per request, never prerendered: a cached answer wouldn't start the function.
  await connection();
  return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
}
