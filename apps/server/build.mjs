// Bundles process entry points so they run from a portable folder
// under plain Node or Electron's Node (ELECTRON_RUN_AS_NODE=1).
import { writeFile } from "node:fs/promises";
import { build } from "esbuild";

const testBuild = process.argv.includes("--test-migrations");
const { metafile } = await build({
  metafile: !testBuild,
  define: { __TEST_MIGRATIONS__: JSON.stringify(testBuild) },
  entryPoints: {
    server: "src/main.ts",
    "terminal-worker": "src/terminal-worker.ts",
    "cli-worker": "../../packages/platform/src/cli-worker.ts",
  },
  outdir: testBuild ? "out/migration-test" : "dist",
  outExtension: { ".js": ".mjs" },
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  sourcemap: "linked",
  // ws probes these optional native addons with try/require; it works without them.
  // Keep the SDK platform binaries out of the build. Sessions require the user's own Claude Code.
  // node-pty is a native addon (prebuilt N-API binaries); it loads from node_modules at runtime.
  external: ["bufferutil", "utf-8-validate", "@anthropic-ai/claude-agent-sdk-*", "node-pty"],
  banner: {
    js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);",
  },
  logLevel: "info",
});
if (metafile) await writeFile("dist/metafile.json", JSON.stringify(metafile));
