import { globSync, readFileSync } from "node:fs";
import { join, matchesGlob } from "node:path";
import { expect, it } from "vitest";
import { liveTests } from "../../../vitest.config.ts";

const root = join(import.meta.dirname, "../../..");

// npm test leaves live tests out by file name, so a test gated on a live switch under any other name
// would start a real CLI whenever that switch is still set in the shell.
it("names every test gated on a live switch so npm test leaves it out", () => {
  const gated = globSync(["apps/*/test/**/*.test.ts", "packages/*/test/**/*.test.ts"], { cwd: root })
    .filter(file => readFileSync(join(root, file), "utf8").match(/process\.env\.TERRET_LIVE/));
  expect(gated.length).toBeGreaterThan(0);
  expect(gated.filter(file => !liveTests.some(pattern => matchesGlob(file, pattern)))).toEqual([]);
});
