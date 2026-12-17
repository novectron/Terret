import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** A runner may itself be in a worktree, with TMP inside that checkout or GIT_DIR inherited from a hook. */
export default function setup() {
  return isolateGit(import.meta.dirname);
}

export function isolateGit(sourceDir: string) {
  // The native call expands 8.3 names such as C:\Users\LONGNA~1, which Windows puts in TEMP for long user names.
  // The CLIs report full paths, so tests that compare paths or grant folders need the full form too.
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "terret-tests-")));
  const options = { cwd: sourceDir, encoding: "utf8" as const, windowsHide: true };
  const previous = new Map<string, string | undefined>();
  function set(name: string, value?: string) {
    if (!previous.has(name)) previous.set(name, process.env[name]);
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  // Raw Node workers do not use Vitest's resolver in a checkout without the new workspace link.
  if (!existsSync(new URL("../../../node_modules/@terret/platform/package.json", import.meta.url))) {
    const platform = new URL("../../../packages/platform/src/", import.meta.url);
    const entries = { "@terret/platform": new URL("index.ts", platform).href, "@terret/platform/pdf": new URL("pdf.ts", platform).href };
    const loader = 'import { registerHooks } from "node:module"; const entries = ' + JSON.stringify(entries) +
      '; registerHooks({ resolve(specifier, context, next) { return next(Object.hasOwn(entries, specifier) ? entries[specifier] : specifier, context); } });';
    set("NODE_OPTIONS", (process.env.NODE_OPTIONS ? process.env.NODE_OPTIONS + " " : "") + "--import=data:text/javascript," + encodeURIComponent(loader));
  }
  for (const name of execFileSync("git", ["rev-parse", "--local-env-vars"], options).trim().split(/\r?\n/)) set(name);
  set("GIT_CEILING_DIRECTORIES");
  const source = spawnSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], options);
  for (const name of ["TEMP", "TMP", "TMPDIR", "GIT_CEILING_DIRECTORIES"]) set(name, root);

  // The ceiling protects plain temp folders. Block ref transactions even for an explicit path to a source worktree.
  if (source.status === 0) {
    const hooks = join(root, "hooks");
    mkdirSync(hooks);
    writeFileSync(join(hooks, "reference-transaction"), '#!/bin/sh\necho "Tests cannot change source repository refs" >&2\nexit 1\n', { mode: 0o755 });
    const common = source.stdout.trim().replaceAll("\\", "/").replace(/[?*\[]/g, "\\$&");
    const config = join(root, "source.config");
    writeFileSync(config, "[core]\n  hooksPath = " + JSON.stringify(hooks.replaceAll("\\", "/")) + "\n");
    // Command-scope includes take precedence over a checkout's own core.hooksPath.
    set("GIT_CONFIG_COUNT", "2");
    for (const [i, dir] of [common, common + "/worktrees/"].entries()) {
      set("GIT_CONFIG_KEY_" + i, "includeIf.gitdir/i:" + dir + ".path");
      set("GIT_CONFIG_VALUE_" + i, config.replaceAll("\\", "/"));
    }
  }
  return () => {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  };
}
