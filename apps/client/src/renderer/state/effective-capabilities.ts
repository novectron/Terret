import type { HarnessCatalog, HarnessInfo } from "@terret/protocol";

export function effectiveCapabilities(info?: HarnessInfo, catalog?: HarnessCatalog | null, discovery?: HarnessCatalog | null) {
  return { ...info?.capabilities, ...catalog?.availability, ...discovery?.availability };
}
