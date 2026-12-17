import { configDefaults, defineConfig } from "vitest/config";
import base, { liveTests } from "./vitest.config.ts";

// Used by `npm run test:live`. Each suite still needs its switch, as described in docs/development/live-tests.md.
export default defineConfig({
  ...base,
  test: { ...base.test, include: liveTests, exclude: configDefaults.exclude },
});
