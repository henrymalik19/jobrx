// The newest desktop app on GitHub Releases (tagged desktop-v1.2.3), so Settings can say when the one running is
// behind. Asked at most every 10 minutes; GitHub unreachable means "don't know", never an error on the page.
import "server-only";

const RELEASES = "https://api.github.com/repos/henrymalik19/jobrx/releases?per_page=20";
const TAG_PREFIX = "desktop-v";

/** The newest published desktop version ("0.1.3"), or null when there's none or GitHub can't be reached. */
export async function latestDesktopVersion(): Promise<string | null> {
  try {
    const res = await fetch(RELEASES, { headers: { accept: "application/vnd.github+json" }, next: { revalidate: 600 }, signal: AbortSignal.timeout(5000) });
    if (!res.ok) return null;
    const releases = (await res.json()) as { tag_name: string; draft: boolean; prerelease: boolean }[];
    const versions = releases.filter((r) => r.tag_name.startsWith(TAG_PREFIX) && !r.draft && !r.prerelease).map((r) => r.tag_name.slice(TAG_PREFIX.length));
    return versions.sort((a, b) => (newerVersion(a, b) ? -1 : newerVersion(b, a) ? 1 : 0))[0] ?? null;
  } catch {
    return null;
  }
}

/** Whether version a is newer than b (1.2.10 > 1.2.9). */
export function newerVersion(a: string, b: string): boolean {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) > (pb[i] ?? 0);
  }
  return false;
}
