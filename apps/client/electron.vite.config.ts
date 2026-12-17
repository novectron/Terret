import { writeFile } from "node:fs/promises";
import type { Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "electron-vite";
import { mermaidFrame } from "./mermaid-frame.ts";

// Keep build metadata outside the directories packaged by electron-builder.
function noticeModules(target: string): Plugin {
  return {
    name: "notice-modules",
    apply: "build",
    async writeBundle(_, bundle) {
      const modules = Object.values(bundle).flatMap(file => file.type === "chunk" ? file.moduleIds : []);
      await writeFile(`out/${target}-modules.json`, JSON.stringify(modules));
    },
  };
}

export default defineConfig({
  main: {
    plugins: [noticeModules("main")],
    build: {
      outDir: "out/main",
      externalizeDeps: false,
      rollupOptions: { input: { index: "src/main/index.ts", "backup-worker": "src/main/backup-worker.ts" }, external: ["electron"] },
    },
  },
  preload: {
    plugins: [noticeModules("preload")],
    build: {
      outDir: "out/preload",
      externalizeDeps: false,
      rollupOptions: {
        input: "src/preload/index.ts",
        external: ["electron"],
        output: { format: "cjs", entryFileNames: "[name].cjs" },
      },
    },
  },
  renderer: {
    root: "src/renderer",
    build: { outDir: "out/renderer", rollupOptions: { input: ["src/renderer/index.html", "src/renderer/audio.html"] } },
    plugins: [react(), mermaidFrame(), noticeModules("renderer")],
  },
});
