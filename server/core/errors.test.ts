import { afterEach, describe, expect, it, vi } from "vitest";
import { check, onStatementTimeout, STATEMENT_TIMEOUT_CODE, unwrap } from "./errors";

afterEach(() => onStatementTimeout(null));

describe("statement timeouts", () => {
  it("tells the listener the operation, and still throws", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const seen: string[] = [];
    onStatementTimeout((op) => seen.push(op));
    const timeout = { data: null, error: { message: "canceling statement due to statement timeout", code: STATEMENT_TIMEOUT_CODE } };
    expect(() => unwrap(timeout, "list companies")).toThrow("list companies: canceling statement");
    expect(() => check({ error: { message: "duplicate", code: "23505" } }, "add board")).toThrow();
    expect(seen).toEqual(["list companies"]);
  });

  it("never lets a broken listener hide the error", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    onStatementTimeout(() => {
      throw new Error("listener broke");
    });
    expect(() => check({ error: { message: "timeout", code: STATEMENT_TIMEOUT_CODE } }, "x")).toThrow("x: timeout");
  });
});
