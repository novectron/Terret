import { APP_VERSION, type HarnessInfo, type HarnessProbe } from "@terret/protocol";
import type { DiagnosticPaths } from "../../shared/bridge.ts";
import { displayPath } from "../ui/path-display.ts";

export function displayVersion(version?: string | null) {
  return version?.match(/^v?\d+\.\d+\.\d+(?:-(?:alpha|beta|rc|preview)(?:[.-]?\d+)?)?$/i)?.[0];
}

type Probes = Record<string, HarnessProbe | undefined>;

/** CLI version output and probe errors can contain arbitrary text. Share only known fields. */
export function diagnosticRows(paths: DiagnosticPaths, harnesses: Pick<HarnessInfo, "id" | "displayName">[], probes?: Probes): [string, string][] {
  const home = paths.homeDir;
  const rows: [string, string][] = [["Terret", APP_VERSION]];
  for (const { id, displayName } of harnesses) {
    const probe = probes?.[id];
    let detail = probes ? "Unavailable" : "Unavailable (server offline)";
    if (probe?.installed) {
      const version = displayVersion(probe.version);
      detail = [version ?? "Version unavailable", displayVersion(probe.testedVersion) && "Last tested " + probe.testedVersion, probe.path ? displayPath(probe.path, home) : "Path unavailable"].filter(Boolean).join(" · ");
    } else if (probe) detail = "Not installed";
    rows.push([displayName, detail]);
  }
  if (!probes && !harnesses.length) rows.push(["Harnesses", "Unavailable (server offline)"]);
  rows.push(["Data folder", displayPath(paths.dataDir, home)]);
  return rows;
}

export function diagnosticsText(paths: DiagnosticPaths, harnesses: Pick<HarnessInfo, "id" | "displayName">[], probes?: Probes) {
  return diagnosticRows(paths, harnesses, probes).map(([label, value]) => `${label}: ${value}`).join("\n");
}
