import { describe, expect, it, vi } from "vitest";
import { warmWeb, webAppToWarm } from "./warm-web";

describe("warming the web app", () => {
  it("calls production's site only when Railway runs the worker in production", () => {
    expect(webAppToWarm({ RAILWAY_ENVIRONMENT_NAME: "production" })).toBe("https://jobrx.ai");
    expect(webAppToWarm({ RAILWAY_ENVIRONMENT_NAME: "staging" })).toBeNull();
    expect(webAppToWarm({})).toBeNull();
  });

  it("calls the warm-up route", async () => {
    const fetcher = vi.fn(async () => new Response(null, { status: 204 }));
    await warmWeb("https://jobrx.ai", fetcher as unknown as typeof fetch);
    expect(fetcher).toHaveBeenCalledWith("https://jobrx.ai/api/warm", expect.objectContaining({ cache: "no-store" }));
  });

  it("never fails the worker, and does nothing without a site", async () => {
    const failing = vi.fn(async () => { throw new Error("down"); });
    await expect(warmWeb("https://jobrx.ai", failing as unknown as typeof fetch)).resolves.toBeUndefined();
    const unused = vi.fn();
    await warmWeb(null, unused as unknown as typeof fetch);
    expect(unused).not.toHaveBeenCalled();
  });
});
