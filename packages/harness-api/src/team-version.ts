import type { HarnessProbe } from "@terret/protocol";

/** Compare a CLI version with a stable release. A prerelease precedes its release. */
export function compareRelease(version: string | null, release: string): number | undefined {
  if (!/^\d+\.\d+\.\d+$/.test(release)) return;
  const match = /^v?(\d+)\.(\d+)\.(\d+)(-[\w.-]+)?(?:\+[\w.-]+)?$/.exec(version ?? "");
  if (match) {
    const required = release.split(".").map(Number);
    const differences = required.map((part, i) => Number(match[i + 1]) - part);
    const difference = differences.find(n => n !== 0) ?? 0;
    return difference || (match[4] ? -1 : 0);
  }
}

export function teamCapability(name: string, version: string | null, minimum: string): HarnessProbe["team"] {
  if ((compareRelease(version, minimum) ?? -1) >= 0) return { capable: true };
  return { capable: false, reason: `Update ${name} to ${minimum} or later for team instructions and delivery receipts.` };
}
