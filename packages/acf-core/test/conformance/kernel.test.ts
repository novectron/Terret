import { createKernel } from "@terret/acf-core";
import { hostConformance } from "./scenarios.ts";

hostConformance("in-process kernel with a scripted host", () => {
  let sequence = 0;
  return createKernel({ file: ":memory:", clock: () => 100, ids: () => `id-${++sequence}` });
});
