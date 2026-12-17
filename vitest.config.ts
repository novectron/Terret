import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";
import { configDefaults, defineConfig } from "vitest/config";

/** Tests that drive a real CLI. They use account quota, so only `npm run test:live` runs them. */
export const liveTests = ["**/live.test.ts", "**/*.live.test.ts"];

export default defineConfig({
  resolve: { alias: [
    { find: "@terret/platform/pdf", replacement: fileURLToPath(new URL("./packages/platform/src/pdf.ts", import.meta.url)) },
    { find: "@terret/platform", replacement: fileURLToPath(new URL("./packages/platform/src/index.ts", import.meta.url)) },
  ] },
  test: {
    include: ["packages/*/test/**/*.test.ts", "apps/*/test/**/*.test.ts"],
    // Excluded by file name, so a TERRET_LIVE switch left set in the shell can't start them.
    exclude: [...configDefaults.exclude, ...liveTests],
    environment: "node",
    globalSetup: ["./apps/server/test/git-isolation.ts"],
    // Each worker can spawn several Git processes and run SQLite transactions at once.
    maxWorkers: process.platform === "win32" && availableParallelism() > 2 ? 2 : undefined,
    // CI runners can be several times slower than a desktop. This only bounds a test that hangs.
    testTimeout: 60_000,
  },
});
