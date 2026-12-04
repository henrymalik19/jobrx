import { describe, expect, it } from "vitest";
import { RESTART_EXIT } from "./apply-update";
import { afterRunnerExit, MAX_RESTARTS } from "./launcher-restarts";

const NOW = 1_000_000_000;
const MIN = 60_000;

describe("afterRunnerExit", () => {
  it("ends with the runner's own exit code when it didn't exit to update", () => {
    expect(afterRunnerExit(0, null, [], NOW)).toEqual({ kind: "exit", code: 0 });
    expect(afterRunnerExit(130, null, [], NOW)).toEqual({ kind: "exit", code: 130 });
    expect(afterRunnerExit(1, null, [], NOW)).toEqual({ kind: "exit", code: 1 });
  });

  it("ends with 1 when the runner was killed, 0 when it vanished without either", () => {
    expect(afterRunnerExit(null, "SIGKILL", [], NOW)).toEqual({ kind: "exit", code: 1 });
    expect(afterRunnerExit(null, null, [], NOW)).toEqual({ kind: "exit", code: 0 });
  });

  it("starts it again after an update restart, and counts it", () => {
    const restarts: number[] = [];
    expect(afterRunnerExit(RESTART_EXIT, null, restarts, NOW)).toEqual({ kind: "restart" });
    expect(restarts).toEqual([NOW]);
  });

  it(`stops after more than ${MAX_RESTARTS} update restarts in 10 minutes`, () => {
    const restarts: number[] = [];
    for (let i = 0; i < MAX_RESTARTS; i++) expect(afterRunnerExit(RESTART_EXIT, null, restarts, NOW + i * MIN).kind).toBe("restart");
    expect(afterRunnerExit(RESTART_EXIT, null, restarts, NOW + MAX_RESTARTS * MIN).kind).toBe("too_many");
  });

  it("forgets restarts older than 10 minutes", () => {
    const restarts = Array.from({ length: 10 }, (_, i) => NOW - (11 + i) * MIN);
    expect(afterRunnerExit(RESTART_EXIT, null, restarts, NOW).kind).toBe("restart");
  });
});
