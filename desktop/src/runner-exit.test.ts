import { describe, expect, it } from "vitest";
import { RESTART_EXIT } from "../../workers/apply-update";
import { SIGNED_OUT_EXIT, TOO_MANY_EXIT } from "../../workers/runner-messages";
import { exitPlan, MAX_RESTARTS, tooManyRestarts } from "./runner-exit";

describe("exitPlan", () => {
  it("goes on quitting when the app is quitting, whatever the code", () => {
    for (const code of [0, 1, SIGNED_OUT_EXIT, RESTART_EXIT, TOO_MANY_EXIT, null]) expect(exitPlan(code, null, true)).toBe("quit");
    expect(exitPlan(0, "stop", true)).toBe("quit");
  });

  it("asks you to sign in when the runner had no session, or you signed out", () => {
    expect(exitPlan(SIGNED_OUT_EXIT, null, false)).toBe("sign_in");
    expect(exitPlan(0, "sign_out", false)).toBe("sign_in");
    // A sign-out stops the runner, which may exit with anything.
    expect(exitPlan(1, "sign_out", false)).toBe("sign_in");
  });

  it("stays stopped after Stop, even when the runner exits badly", () => {
    expect(exitPlan(0, "stop", false)).toBe("stopped");
    expect(exitPlan(1, "stop", false)).toBe("stopped");
  });

  it("starts it again at once after an update restart, or the LinkedIn setting changing", () => {
    expect(exitPlan(RESTART_EXIT, null, false)).toBe("start_now");
    expect(exitPlan(0, "linkedin", false)).toBe("start_now");
  });

  it("waits when the most runners already run on the account", () => {
    expect(exitPlan(TOO_MANY_EXIT, null, false)).toBe("too_many");
  });

  it("counts anything else as a failure, a clean exit and a crash alike", () => {
    expect(exitPlan(0, null, false)).toBe("failure");
    expect(exitPlan(1, null, false)).toBe("failure");
    expect(exitPlan(null, null, false)).toBe("failure");
  });

  it("uses exit codes of its own, apart from each other and from a crash", () => {
    const codes = [SIGNED_OUT_EXIT, TOO_MANY_EXIT, RESTART_EXIT];
    expect(new Set(codes).size).toBe(codes.length);
    for (const c of codes) expect([0, 1, 130]).not.toContain(c);
  });
});

describe("tooManyRestarts", () => {
  const now = 1_000_000_000;
  const minutesAgo = (m: number) => now - m * 60_000;

  it("keeps starting it again up to the limit in 10 minutes", () => {
    const failures = Array.from({ length: MAX_RESTARTS }, (_, i) => minutesAgo(i));
    expect(tooManyRestarts(failures, now)).toBe(false);
    expect(tooManyRestarts([...failures, now], now)).toBe(true);
  });

  it("forgets failures older than 10 minutes", () => {
    const old = Array.from({ length: 10 }, (_, i) => minutesAgo(11 + i));
    expect(tooManyRestarts([...old, now], now)).toBe(false);
  });
});
