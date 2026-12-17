import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkedWorktreePath, relativeGitPath } from "@terret/git";
import { scopedFile } from "@terret/harness-api";
import { folderKey, insideFolder } from "@terret/platform";
import { expect, it, onTestFinished } from "vitest";

it.runIf(process.platform === "win32")("accepts a Windows short project name but refuses an escaping junction", ({ skip }) => {
  const parent = realpathSync.native(mkdtempSync(join(tmpdir(), "terret-short-")));
  onTestFinished(() => rmSync(parent, { recursive: true, force: true }));
  const project = join(parent, "LongProjectFolder");
  mkdirSync(project);
  const listing = execFileSync("cmd.exe", ["/d", "/c", "dir /x"], { cwd: parent, encoding: "utf8", windowsHide: true });
  const alias = listing.match(/\s(\S+~\d+)\s+LongProjectFolder\s*$/im)?.[1];
  if (!alias) return skip("8.3 names are disabled on this volume");

  const short = join(parent, alias);
  expect(folderKey(short)).toBe(folderKey(project));
  const file = join(short, "settings.json");
  writeFileSync(file, "{}");
  expect(insideFolder(project, file)).toBe(true);
  expect(scopedFile(project, file)).toBe(file);
  expect(relativeGitPath(project, short, "new.txt")).toBe("new.txt");
  expect(relativeGitPath(short, short, join(project, "settings.json"))).toBe("settings.json");

  const link = join(short, "LINKED~1");
  symlinkSync(parent, link, "junction");
  expect(folderKey(link)).toBe(folderKey(join(project, "LINKED~1")));
  expect(() => scopedFile(short, join(link, "settings.json"))).toThrow(/linked/);
  expect(() => checkedWorktreePath(short, "LINKED~1/new.txt")).toThrow(/outside the project/);
});
