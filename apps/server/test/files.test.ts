import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git } from "../../../packages/git/src/git.ts";
import { afterEach, describe, expect, it } from "vitest";
import { FileIndex, scoreMatch } from "../src/files.ts";
import { suggestedScripts } from "../src/project-scripts.ts";

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

function tree(gitRepo: boolean) {
  const d = mkdtempSync(join(tmpdir(), "mgr-files-"));
  dirs.push(d);
  mkdirSync(join(d, "src", "ui"), { recursive: true });
  mkdirSync(join(d, "node_modules", "x"), { recursive: true });
  writeFileSync(join(d, "src", "ui", "Button.tsx"), "");
  writeFileSync(join(d, "src", "button-utils.ts"), "");
  writeFileSync(join(d, "README.md"), "");
  writeFileSync(join(d, "node_modules", "x", "button.js"), "");
  writeFileSync(join(d, ".gitignore"), "node_modules/\n");
  return d;
}

describe("file search", () => {
  it("lists immediate children, filters the index and refreshes changes", async () => {
    const d = tree(true);
    await git(d, ["init", "-q"]);
    const index = new FileIndex(), root = { projectId: "test" };
    const listing = await index.browse(d, { root });
    expect(listing.entries.map(e => e.path)).toEqual(["src", ".gitignore", "README.md"]);
    expect((await index.browse(d, { root, directory: "src" })).entries[0]).toEqual({ path: "src/ui", directory: true });
    writeFileSync(join(d, "another.ts"), "");
    expect((await index.browse(d, { root, query: "ANOTHER", refresh: true })).entries[0]?.path).toBe("another.ts");
    await expect(index.browse(d, { root, directory: "../" })).rejects.toThrow(/Invalid/);
  });

  it("suggests fixed script names without interpreting manifest content", async () => {
    const root = tree(false);
    const file = join(root, "package.json");
    writeFileSync(file, JSON.stringify({ packageManager: "pnpm@10.0.0", scripts: { dev: "custom", test: "test", release: "go" } }));
    expect(await suggestedScripts(root)).toEqual({ dev: "pnpm run dev", test: "pnpm run test" });
    writeFileSync(file, JSON.stringify({ scripts: { build: "compiler", test: "test" } }));
    expect(await suggestedScripts(root)).toEqual({ build: "npm run build", test: "npm test" });
    writeFileSync(file, "{");
    expect(await suggestedScripts(root)).toEqual({});
  });

  it("refuses a directory junction to another folder", async () => {
    const root = tree(false);
    symlinkSync(tree(false), join(root, "outside"), "junction");
    await expect(new FileIndex().browse(root, { root: { projectId: "p" }, directory: "outside" })).rejects.toThrow(/Invalid/);
  });
  it("ranks file-name matches first and skips ignored folders (git)", async () => {
    const d = tree(true);
    await git(d, ["init", "-q"]);
    const r = await new FileIndex().search(d, "button", 10);
    expect(r.map((f) => f.relative)).toEqual(["src/ui/Button.tsx", "src/button-utils.ts"]);
    expect(r[0]!.path).toBe(join(d, "src/ui/Button.tsx"));
  });

  it("keeps an empty Git listing empty when the folder contains only ignored files", async () => {
    const d = tree(true);
    await git(d, ["init", "-q"]);
    writeFileSync(join(d, ".gitignore"), "*\n");
    expect(await new FileIndex().search(d, "", 10)).toEqual([]);
  });

  it("walks folders outside git, skipping node_modules", async () => {
    const d = tree(false);
    const r = await new FileIndex().search(d, "", 10);
    expect(r.map((f) => f.relative).sort()).toEqual([".gitignore", "README.md", "src/button-utils.ts", "src/ui/Button.tsx"]);
  });

  it("propagates Git errors instead of walking ignored files", async () => {
    const d = tree(true);
    await git(d, ["init", "-q"]);
    writeFileSync(join(d, ".git", "index"), "invalid index");
    await expect(new FileIndex().search(d, "", 10)).rejects.toThrow(/index/i);
  });

  it("scores subsequences lowest", () => {
    expect(scoreMatch("src/ui/button.tsx", "button")).toBeGreaterThan(scoreMatch("src/ui/button.tsx", "uibtn"));
    expect(scoreMatch("src/ui/button.tsx", "uibtn")).toBeGreaterThan(0);
    expect(scoreMatch("src/ui/button.tsx", "zzz")).toBe(0);
  });
});
