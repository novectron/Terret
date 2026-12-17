import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, onTestFinished } from "vitest";
import { releaseVersion } from "../build/check-version.mjs";
import { checkFeed, releaseNotes } from "../../../scripts/check-release.mjs";
import { verifyRelease, verifyServer } from "../../../scripts/verify-release.mjs";

function directory() {
  const path = mkdtempSync(join(tmpdir(), "terret-release-"));
  onTestFinished(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

test("requires a consistent stable version", () => {
  const root = directory();
  mkdirSync(join(root, "apps/client"), { recursive: true });
  writeFileSync(join(root, "package.json"), '{"version":"0.1.0"}');
  const app = join(root, "apps/client/package.json");
  writeFileSync(app, '{"version":"0.1.1"}');
  assert.throws(() => releaseVersion(root), /matching stable/);
  writeFileSync(app, '{"version":"0.1.0"}');
  assert.equal(releaseVersion(root), "0.1.0");
});

test("requires a GitHub feed for the release repository", () => {
  const config = readFileSync(join(import.meta.dirname, "../electron-builder.yml"), "utf8")
    .replace(/^  owner: .*$/m, "  owner: example")
    .replace(/^  repo: .*$/m, "  repo: terret");
  checkFeed(config, "example/terret");
  assert.throws(() => checkFeed(config, "other/terret"));
  assert.throws(() => checkFeed(config, "example/other"));
  for (const invalid of [config.replace("github", "generic"), config.replace("The Terret Authors", "<holder>")])
    assert.throws(() => checkFeed(invalid, "example/terret"));
});

test("extracts only a nonempty bracketed release section", () => {
  const log = "## [Unreleased]\r\n\r\n## [0.1.0]\r\n\r\nFirst release\r\n## [0.0.1]\r\nOlder";
  assert.equal(releaseNotes(log, "0.1.0"), "First release");
  assert.equal(releaseNotes(log, "0.0.1"), "Older");
  assert.throws(() => releaseNotes(log, "0.2.0"));
  assert.throws(() => releaseNotes(log.replace("First release", ""), "0.1.0"));
});

test("requires the CLI lifetime worker and native terminal resources", () => {
  const server = directory();
  for (const script of ["server.mjs", "terminal-worker.mjs"]) writeFileSync(join(server, script), "script");
  assert.throws(() => verifyServer(server), /cli-worker/);
  writeFileSync(join(server, "cli-worker.mjs"), "script");
  assert.throws(() => verifyServer(server), /node-pty/);
  const pty = join(server, "node_modules/node-pty");
  for (const dir of ["lib", "prebuilds/win32-x64/conpty"]) mkdirSync(join(pty, dir), { recursive: true });
  for (const file of ["package.json", "lib/index.js", "lib/windowsPtyAgent.js"]) writeFileSync(join(pty, file), "file");
  const native = join(pty, "prebuilds/win32-x64");
  for (const file of ["conpty.node", "conpty_console_list.node", "pty.node", "winpty-agent.exe",
    "winpty.dll", "conpty/conpty.dll"]) writeFileSync(join(native, file), "file");
  assert.throws(() => verifyServer(server), /OpenConsole/);
  writeFileSync(join(native, "conpty/OpenConsole.exe"), "file");
  verifyServer(server);
});

test("rejects corrupted full installers before serving", async () => {
  const root = directory();
  const name = "Terret-0.1.1-setup.exe";
  writeFileSync(join(root, name), "corrupt");
  writeFileSync(join(root, "latest.yml"), JSON.stringify({ version: "0.1.1", files: [{ url: name, sha512: "wrong" }] }));
  await assert.rejects(verifyRelease(root, "0.1.1", true), /checksum mismatch/);
});

test("stages before invoking the previous uninstaller and relaunches only on successful forced silent updates", () => {
  const script = readFileSync(join(import.meta.dirname, "../build/setup.nsi"), "utf8");
  assert.match(script, /extractEmbeddedAppPackage[\s\S]*ExecWait .*\/S --updated _\?=\$oldApp[\s\S]*Rename "\$stageDir" "\$targetDir"/);
  assert.match(script, /Function \.onInstSuccess\s+\$\{If\} \$\{Silent\}\s+\$\{AndIf\} \$\{isUpdated\}\s+\$\{AndIf\} \$\{isForceRun\}\s+Call startTerret/);
});

test("WinGet uses the NSIS uninstall key, silent defaults and package-in-use response", () => {
  const script = readFileSync(join(import.meta.dirname, "../build/setup.nsi"), "utf8");
  const manifest = readFileSync(join(import.meta.dirname, "../../../packaging/winget/Terret.Terret.installer.yaml"), "utf8");
  assert.match(manifest, /ProductCode: 84a61607-9c63-5c9d-85fb-3d73988e7f28/);
  assert.match(manifest, /InstallerReturnCode: 3\s+ReturnResponse: packageInUse/);
  assert.doesNotMatch(manifest, /InstallerSwitches:/);
  for (const line of script.match(/^\s*MessageBox .+$/gm) ?? []) assert.match(line, /\/SD ID/);
  assert.match(script, /\/SD IDCANCEL IDRETRY checkAgain[\s\S]*?StrCmp \$0 1 0 \+2\s+StrCpy \$2 3\s+SetErrorLevel \$2\s+Quit/);
  assert.ok(script.includes('StrCpy $targetDir "$INSTDIR\\app"'));
});
