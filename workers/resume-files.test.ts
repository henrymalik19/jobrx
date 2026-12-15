import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resumeSaver } from "./resume-files";

let dir = "";
afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

describe("resumeSaver", () => {
  it("never overwrites a resume a waiting form has attached, and keeps the name the employer sees", async () => {
    dir = await mkdtemp(path.join(tmpdir(), "resume-files-"));
    const save = resumeSaver(dir);
    const first = await save(new TextEncoder().encode("first"), "Sam Lee Resume.pdf");
    const second = await save(new TextEncoder().encode("second"), "Sam Lee Resume.pdf");
    expect(second).not.toBe(first);
    expect(path.basename(first)).toBe("Sam Lee Resume.pdf");
    expect(path.basename(second)).toBe("Sam Lee Resume.pdf");
    expect(await readFile(first, "utf8")).toBe("first");
    expect(await readFile(second, "utf8")).toBe("second");
  });

  it("drops characters a file name can't have", async () => {
    dir = await mkdtemp(path.join(tmpdir(), "resume-files-"));
    const file = await resumeSaver(dir)(new Uint8Array([1]), "Sam/Lee: Resume?.pdf");
    expect(path.basename(file)).toBe("SamLee Resume.pdf");
  });
});
