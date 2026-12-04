import { afterEach, describe, expect, it, vi } from "vitest";
import { egressReport, egressSummary, meteredFetch, requestKind } from "./egress-meter";

describe("requestKind", () => {
  it("takes ids out and keeps the columns selected", () => {
    const url = new URL("https://x.supabase.co/rest/v1/matches?select=id,score&user_id=eq.5d3c1a2b-1111-2222-3333-444455556666");
    expect(requestKind("GET", url)).toBe("GET /rest/v1/matches select=id,score");
    expect(requestKind("GET", new URL("https://x.supabase.co/storage/v1/object/apply-runs/u1/a/shot.jpg"))).toBe("GET /storage/v1/object/apply-runs/…");
  });
});

describe("meteredFetch", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    egressSummary();
  });

  it("counts each answer, logs a big one, and sums them up biggest first", async () => {
    const bodies: Record<string, string> = { "/rest/v1/jobs": "x".repeat(150_000), "/rest/v1/users": "{}" };
    vi.stubGlobal("fetch", async (input: string) => new Response(bodies[new URL(input).pathname]));
    const lines: string[] = [];
    const f = meteredFetch("worker", (l) => lines.push(l));
    await (await f("https://x.supabase.co/rest/v1/jobs?select=description_md")).text();
    await (await f("https://x.supabase.co/rest/v1/users?select=id")).text();
    await (await f("https://x.supabase.co/rest/v1/users?select=id")).text();
    await new Promise((r) => setTimeout(r, 10));
    expect(lines).toEqual(["[egress] worker: 150 KB for GET /rest/v1/jobs select=description_md"]);
    const summary = egressSummary();
    expect(summary[0]).toMatch(/^\[egress\] 150 KB in 3 requests/);
    expect(summary[1]).toContain("(1×) GET /rest/v1/jobs");
    expect(summary[2]).toContain("(2×) GET /rest/v1/users");
    expect(egressSummary()).toEqual([]);
  });
});

describe("egressReport", () => {
  it("returns the totals with the lines, then starts again", async () => {
    vi.stubGlobal("fetch", async () => new Response("x".repeat(2_000)));
    const f = meteredFetch("worker", () => {});
    await (await f("https://x.supabase.co/rest/v1/jobs?select=id")).text();
    await (await f("https://x.supabase.co/rest/v1/jobs?select=id")).text();
    await new Promise((r) => setTimeout(r, 10));
    const report = egressReport();
    expect(report).toMatchObject({ bytes: 4_000, requests: 2 });
    expect(report.lines[0]).toBe("[egress] 4 KB in 2 requests; the biggest:");
    expect(egressReport()).toEqual({ bytes: 0, requests: 0, lines: [] });
    vi.unstubAllGlobals();
  });
});
