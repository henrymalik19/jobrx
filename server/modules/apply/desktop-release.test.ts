import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const { newerVersion } = await import("./desktop-release");

describe("newerVersion", () => {
  it("compares each part as a number", () => {
    expect(newerVersion("0.1.10", "0.1.9")).toBe(true);
    expect(newerVersion("0.2.0", "0.1.99")).toBe(true);
    expect(newerVersion("0.1.9", "0.1.10")).toBe(false);
  });

  it("is false for the same version", () => {
    expect(newerVersion("0.1.3", "0.1.3")).toBe(false);
    expect(newerVersion("1.0", "1.0.0")).toBe(false);
  });
});
