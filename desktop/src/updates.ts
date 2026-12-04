// Which newer version of the desktop app to offer, from GitHub's list of releases (main.ts asks GitHub; this decides).
import { CHECKSUMS_FILE, isOwnReleaseAsset, type ReleaseAsset } from "../../shared/release-checksums";

/** Releases are tagged desktop-v1.2.3. */
export const TAG_PREFIX = "desktop-v";

export type { ReleaseAsset };
export type Release = { tag_name: string; draft: boolean; prerelease: boolean; assets: ReleaseAsset[] };
/** A newer version to install: its version, where to download it, the file's name, and the release's checksums. */
export type Update = { version: string; url: string; file: string; checksumsUrl: string };

/** Whether version a is newer than b (1.2.10 > 1.2.9). */
export function newer(a: string, b: string): boolean {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) > (pb[i] ?? 0);
  }
  return false;
}

/**
 * This computer's installer in a release (the Mac's disk image for its chip, or the Windows setup) and the
 * release's checksums file, both downloaded from this repository's releases. Null without either: a release
 * without checksums is never installed.
 */
export function installerFor(
  assets: ReleaseAsset[],
  platform: string = process.platform,
  arch: string = process.arch,
): { installer: ReleaseAsset; checksums: ReleaseAsset } | null {
  const own = assets.filter(isOwnReleaseAsset);
  const wanted = platform === "darwin" ? (n: string) => n.endsWith(`-${arch}.dmg`) : (n: string) => n.endsWith(".exe");
  const installer = own.find((a) => wanted(a.name));
  const checksums = own.find((a) => a.name === CHECKSUMS_FILE);
  return installer && checksums ? { installer, checksums } : null;
}

/**
 * The newest published release with an installer and checksums for this computer, when its version (x.y.z) is
 * newer than `current`; else null. GitHub lists releases newest first; drafts, pre-releases and releases without
 * this computer's installer are skipped.
 */
export function availableUpdate(releases: Release[], current: string, platform: string = process.platform, arch: string = process.arch): Update | null {
  const latest = releases.find((r) => r.tag_name.startsWith(TAG_PREFIX) && !r.draft && !r.prerelease && installerFor(r.assets, platform, arch));
  const version = latest?.tag_name.slice(TAG_PREFIX.length);
  const found = latest && installerFor(latest.assets, platform, arch);
  if (!latest || !version || !/^\d+\.\d+\.\d+$/.test(version) || !found || !newer(version, current)) return null;
  return { version, url: found.installer.browser_download_url, file: found.installer.name, checksumsUrl: found.checksums.browser_download_url };
}
