import { describe, expect, it } from "vitest";
import { CHECKSUMS_FILE, RELEASE_DOWNLOAD_PREFIX } from "../../shared/release-checksums";
import { availableUpdate, installerFor, newer, type Release } from "./updates";

const asset = (name: string, url = `${RELEASE_DOWNLOAD_PREFIX}desktop-v0.0.0/${name}`) => ({ name, browser_download_url: url });
const release = (tag: string, names: string[], more: Partial<Release> = {}): Release => ({ tag_name: tag, draft: false, prerelease: false, assets: names.map((n) => asset(n)), ...more });
const BOTH = ["Jobrx-0.0.0-arm64.dmg", "Jobrx-0.0.0-x64.dmg", "Jobrx-Setup-0.0.0.exe", CHECKSUMS_FILE];

describe("newer", () => {
  it("compares versions part by part, as numbers", () => {
    expect(newer("1.2.10", "1.2.9")).toBe(true);
    expect(newer("1.2.9", "1.2.10")).toBe(false);
    expect(newer("0.2.0", "0.1.99")).toBe(true);
    expect(newer("1.0.0", "1.0.0")).toBe(false);
  });

  it("treats a missing part as 0", () => {
    expect(newer("1.2", "1.2.0")).toBe(false);
    expect(newer("1.2.1", "1.2")).toBe(true);
  });
});

describe("installerFor", () => {
  it("picks the Mac disk image for this chip, with the release's checksums", () => {
    expect(installerFor(BOTH.map((n) => asset(n)), "darwin", "arm64")).toMatchObject({ installer: { name: "Jobrx-0.0.0-arm64.dmg" }, checksums: { name: CHECKSUMS_FILE } });
    expect(installerFor(BOTH.map((n) => asset(n)), "darwin", "x64")?.installer.name).toBe("Jobrx-0.0.0-x64.dmg");
  });

  it("picks the setup on Windows", () => {
    expect(installerFor(BOTH.map((n) => asset(n)), "win32", "x64")?.installer.name).toBe("Jobrx-Setup-0.0.0.exe");
  });

  it("finds nothing when the release has no installer for this computer", () => {
    expect(installerFor([asset("Jobrx-Setup-0.0.0.exe"), asset(CHECKSUMS_FILE)], "darwin", "arm64")).toBeNull();
    expect(installerFor([asset("Jobrx-0.0.0-arm64.dmg"), asset(CHECKSUMS_FILE)], "win32", "x64")).toBeNull();
  });

  it("takes nothing from a release without checksums", () => {
    expect(installerFor([asset("Jobrx-Setup-0.0.0.exe")], "win32", "x64")).toBeNull();
  });

  it("takes no installer downloaded from anywhere but this repository's releases", () => {
    const elsewhere = [asset("Jobrx-Setup-0.0.0.exe", "https://example.test/Jobrx-Setup-0.0.0.exe"), asset(CHECKSUMS_FILE)];
    expect(installerFor(elsewhere, "win32", "x64")).toBeNull();
    const oddName = [asset("Jobrx Setup;rm.exe"), asset(CHECKSUMS_FILE)];
    expect(installerFor(oddName, "win32", "x64")).toBeNull();
  });
});

describe("availableUpdate", () => {
  it("offers the newest release when it's newer than this version, with where its checksums are", () => {
    const releases = [release("desktop-v0.1.5", BOTH), release("desktop-v0.1.4", BOTH)];
    expect(availableUpdate(releases, "0.1.4", "win32", "x64")).toEqual({
      version: "0.1.5",
      url: `${RELEASE_DOWNLOAD_PREFIX}desktop-v0.0.0/Jobrx-Setup-0.0.0.exe`,
      file: "Jobrx-Setup-0.0.0.exe",
      checksumsUrl: `${RELEASE_DOWNLOAD_PREFIX}desktop-v0.0.0/${CHECKSUMS_FILE}`,
    });
  });

  it("offers nothing when this version is the newest, or newer", () => {
    expect(availableUpdate([release("desktop-v0.1.5", BOTH)], "0.1.5", "win32", "x64")).toBeNull();
    expect(availableUpdate([release("desktop-v0.1.5", BOTH)], "0.2.0", "win32", "x64")).toBeNull();
    expect(availableUpdate([], "0.1.0", "win32", "x64")).toBeNull();
  });

  it("offers nothing for a tag that isn't a plain version", () => {
    expect(availableUpdate([release("desktop-v9.9.9-evil", BOTH)], "0.1.0", "win32", "x64")).toBeNull();
    expect(availableUpdate([release("desktop-v1.0", BOTH)], "0.1.0", "win32", "x64")).toBeNull();
  });

  it("offers the highest version, whatever order GitHub lists them in", () => {
    const releases = [release("desktop-v0.1.9", BOTH), release("desktop-v0.1.8", BOTH), release("desktop-v0.1.10", BOTH)];
    expect(availableUpdate(releases, "0.1.9", "win32", "x64")?.version).toBe("0.1.10");
    expect(availableUpdate(releases, "0.1.10", "win32", "x64")).toBeNull();
  });

  it("skips drafts, pre-releases and other tags", () => {
    const releases = [
      release("desktop-v0.3.0", BOTH, { draft: true }),
      release("desktop-v0.2.5", BOTH, { prerelease: true }),
      release("v9.9.9", BOTH),
      release("desktop-v0.2.0", BOTH),
    ];
    expect(availableUpdate(releases, "0.1.0", "darwin", "arm64")?.version).toBe("0.2.0");
  });

  it("skips a release without this computer's installer (still building), for the one before it", () => {
    // The Mac build finished first: Windows gets offered the last release that has its setup.
    const releases = [release("desktop-v0.1.6", ["Jobrx-0.1.6-arm64.dmg", CHECKSUMS_FILE]), release("desktop-v0.1.5", BOTH)];
    expect(availableUpdate(releases, "0.1.4", "win32", "x64")?.version).toBe("0.1.5");
    expect(availableUpdate(releases, "0.1.4", "darwin", "arm64")?.version).toBe("0.1.6");
    // Already on that one: nothing.
    expect(availableUpdate(releases, "0.1.5", "win32", "x64")).toBeNull();
  });
});
