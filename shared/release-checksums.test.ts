import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { isOwnReleaseAsset, matchesChecksum, parseChecksums, RELEASE_DOWNLOAD_PREFIX } from "./release-checksums";

const bytes = new TextEncoder().encode("installer bytes");
const sha = createHash("sha512").update(bytes).digest("hex");

describe("parseChecksums", () => {
  it("reads sha512sum's lines, text and binary mode, and skips anything else", () => {
    const other = "a".repeat(128);
    const sums = parseChecksums(`${sha}  Jobrx-Setup-0.2.0.exe\r\n${other} *Jobrx-0.2.0-arm64.dmg\nnot a line\n${"b".repeat(64)}  short.exe\n`);
    expect([...sums]).toEqual([
      ["Jobrx-Setup-0.2.0.exe", sha],
      ["Jobrx-0.2.0-arm64.dmg", other],
    ]);
  });
});

describe("matchesChecksum", () => {
  it("takes only the bytes the release lists", () => {
    expect(matchesChecksum(bytes, sha)).toBe(true);
    expect(matchesChecksum(bytes, sha.toUpperCase())).toBe(true);
    expect(matchesChecksum(new TextEncoder().encode("tampered"), sha)).toBe(false);
    expect(matchesChecksum(bytes, "")).toBe(false);
    expect(matchesChecksum(bytes, "zz".repeat(64))).toBe(false);
  });
});

describe("isOwnReleaseAsset", () => {
  it("takes only this repository's release downloads with plain file names", () => {
    expect(isOwnReleaseAsset({ name: "Jobrx-Setup-0.2.0.exe", browser_download_url: `${RELEASE_DOWNLOAD_PREFIX}desktop-v0.2.0/Jobrx-Setup-0.2.0.exe` })).toBe(true);
    expect(isOwnReleaseAsset({ name: "Jobrx-Setup-0.2.0.exe", browser_download_url: "https://evil.example/Jobrx-Setup-0.2.0.exe" })).toBe(false);
    expect(isOwnReleaseAsset({ name: "Jobrx-Setup-0.2.0.exe", browser_download_url: "https://github.com/someone/jobrx/releases/download/x/Jobrx-Setup-0.2.0.exe" })).toBe(false);
    expect(isOwnReleaseAsset({ name: "../evil.exe", browser_download_url: `${RELEASE_DOWNLOAD_PREFIX}desktop-v0.2.0/evil.exe` })).toBe(false);
  });
});
