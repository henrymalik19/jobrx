// The desktop app's update check: which release asset to take, and whether a downloaded installer is the one the
// release says it is. Each release built by .github/workflows/desktop.yml carries SHA512SUMS.txt ("<sha512 hex>
// <file name>" per line, as `sha512sum` writes it); an installer whose SHA-512 doesn't match, or a release without
// the file, is never opened.
import { createHash, timingSafeEqual } from "node:crypto";

/** The checksums file each desktop release carries. */
export const CHECKSUMS_FILE = "SHA512SUMS.txt";

/** Where this app's installers come from: GitHub Releases of the Jobrx repository, nowhere else. */
export const RELEASE_DOWNLOAD_PREFIX = "https://github.com/henrymalik19/jobrx/releases/download/";

/** A release asset as GitHub's API lists it. */
export type ReleaseAsset = { name: string; browser_download_url: string };

/** Whether an asset is downloaded from this repository's releases (and has a plain file name). */
export function isOwnReleaseAsset(asset: ReleaseAsset): boolean {
  return asset.browser_download_url.startsWith(RELEASE_DOWNLOAD_PREFIX) && /^[\w.-]+$/.test(asset.name);
}

/**
 * Reads a SHA512SUMS.txt: file name → lower-case hex SHA-512. Lines that aren't "<128 hex> <name>" (with sha512sum's
 * optional "*" before a binary file's name) are ignored.
 */
export function parseChecksums(text: string): Map<string, string> {
  const sums = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const m = /^([0-9a-fA-F]{128})\s+\*?(\S+)\s*$/.exec(line.trim());
    if (m) sums.set(m[2], m[1].toLowerCase());
  }
  return sums;
}

/** Whether `bytes` have the SHA-512 a release lists for them (hex). */
export function matchesChecksum(bytes: Uint8Array, expectedHex: string): boolean {
  if (!/^[0-9a-f]{128}$/i.test(expectedHex)) return false;
  const actual = createHash("sha512").update(bytes).digest();
  const expected = Buffer.from(expectedHex, "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
