// Counts what Supabase sends back (its egress, which the free plan caps at 5 GB a month), per kind of request, so
// the logs say where it goes: a request answering 100 KB or more is logged on its own, and a worker or the apply
// runner logs its totals (the biggest first) when it ends or every hour. Given to each Supabase client as its fetch.

/** A response at least this big is logged on its own. */
const BIG_BYTES = 100_000;

type Tally = { calls: number; bytes: number };
const tally = new Map<string, Tally>();

const kb = (bytes: number) => (bytes >= 1e6 ? `${(bytes / 1e6).toFixed(2)} MB` : `${Math.round(bytes / 1000)} KB`);

/**
 * A request as one kind: its method, path (ids taken out) and, for the database, the columns it selects, so the
 * same query from anywhere counts together.
 */
export function requestKind(method: string, url: URL): string {
  const path = url.pathname.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ":id").replace(/\/storage\/v1\/object\/(sign\/|public\/)?([^/]+)\/.*/, "/storage/v1/object/$1$2/…");
  const select = url.searchParams.get("select");
  return `${method} ${path}${select ? ` select=${select.slice(0, 120)}` : ""}`;
}

function record(kind: string, bytes: number, where: string, log: (line: string) => void) {
  const t = tally.get(kind) ?? { calls: 0, bytes: 0 };
  t.calls++;
  t.bytes += bytes;
  tally.set(kind, t);
  if (bytes >= BIG_BYTES) log(`[egress] ${where}: ${kb(bytes)} for ${kind}`);
}

/**
 * A fetch for a Supabase client that counts each response's size (from its length header, or by reading a copy
 * when there's none). `where` names the client in the log (worker, runner, web).
 */
export function meteredFetch(where: string, log: (line: string) => void = console.log): typeof fetch {
  return async (input, init) => {
    const res = await fetch(input, init);
    try {
      const request = input instanceof Request ? input : null;
      const url = new URL(request ? request.url : String(input));
      const kind = requestKind((init?.method ?? request?.method ?? "GET").toUpperCase(), url);
      const length = Number(res.headers.get("content-length"));
      if (Number.isFinite(length) && length > 0) record(kind, length, where, log);
      else if (res.body) void res.clone().arrayBuffer().then((b) => record(kind, b.byteLength, where, log), () => undefined);
    } catch {
      // Counting never gets in the way of the request.
    }
    return res;
  };
}

/** The totals so far: bytes, requests and log lines (the biggest `top` kinds first); starts counting again. */
export function egressReport(top = 10): { bytes: number; requests: number; lines: string[] } {
  const rows = [...tally.entries()].sort((a, b) => b[1].bytes - a[1].bytes);
  const bytes = rows.reduce((sum, [, t]) => sum + t.bytes, 0);
  const requests = rows.reduce((n, [, t]) => n + t.calls, 0);
  tally.clear();
  if (!rows.length) return { bytes: 0, requests: 0, lines: [] };
  return {
    bytes,
    requests,
    lines: [
      `[egress] ${kb(bytes)} in ${requests} requests; the biggest:`,
      ...rows.slice(0, top).map(([kind, t]) => `[egress]   ${kb(t.bytes)} (${t.calls}×) ${kind}`),
    ],
  };
}

/** The totals so far as log lines, the biggest first (`top` kinds), and starts counting again. */
export function egressSummary(top = 10): string[] {
  return egressReport(top).lines;
}
