import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { protectEditorPath } from "../src/editor-acl.ts";
import { accessRules, userSid } from "./acl.ts";

const system = (exe: string, args: string[]) =>
  execFileSync(join(process.env.SystemRoot!, "System32", exe), args, { encoding: "utf8", windowsHide: true });

function folder() {
  const root = mkdtempSync(join(tmpdir(), "terret-acl-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

it.skipIf(process.platform !== "win32")("replaces explicit entries a new folder starts with, as on an administrator account", () => {
  const root = folder();
  const sid = userSid();
  // Without inheritable entries on the parent, Windows gives the child explicit default entries.
  system("icacls.exe", [root, "/inheritance:r", "/grant:r", `*${sid}:F`]);
  const edit = join(root, "edit");
  mkdirSync(edit);
  expect(accessRules(edit).length).toBeGreaterThan(1);
  protectEditorPath(edit, true);
  expect(accessRules(edit)).toEqual([`protected ${sid} Allow FullControl ContainerInherit, ObjectInherit inherited=False`]);
});

it.skipIf(process.platform !== "win32")("refuses a linked editor folder", () => {
  const root = folder();
  const target = join(root, "target");
  mkdirSync(target);
  symlinkSync(target, join(root, "link"), "junction");
  expect(() => protectEditorPath(join(root, "link"), true)).toThrow("External editing is unavailable");
});
