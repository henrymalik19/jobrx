import { timingSafeEqual } from "node:crypto";

/** Whether a request's Authorization header is `Bearer <secret>` (compared in constant time), as Vercel's cron sends it. */
export function cronAuthorized(header: string | null, secret: string): boolean {
  const given = Buffer.from(header ?? "");
  const expected = Buffer.from(`Bearer ${secret}`);
  return given.length === expected.length && timingSafeEqual(given, expected);
}
