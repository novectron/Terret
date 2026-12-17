import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { extractFile } from "@electron/asar";
import { load } from "js-yaml";
import { releaseVersion } from "../apps/client/build/check-version.mjs";

const root = resolve(import.meta.dirname, "..");
const yaml = path => load(readFileSync(path, "utf8"));

export async function verifyRelease(directory, version, local = false) {
  const metadata = yaml(join(directory, "latest.yml"));
  const name = `Terret-${version}-setup.exe`;
  assert.equal(metadata.version, version, "Unexpected update version");
  assert.equal(metadata.files.length, 1, "Expected one full installer");
  const [file] = metadata.files;
  assert.equal(file.url, name);
  if (file.size !== undefined) assert.equal(file.size, statSync(join(directory, name)).size);
  const hash = createHash("sha512");
  for await (const chunk of createReadStream(join(directory, name))) hash.update(chunk);
  assert.equal(hash.digest("base64"), file.sha512, "Installer checksum mismatch");
  const resources = join(directory, "win-unpacked", "resources");
  const notices = "THIRD-PARTY-NOTICES.txt";
  assert.deepEqual(readFileSync(join(resources, notices)), readFileSync(join(root, notices)), "Packaged notices differ");
  const feed = yaml(join(resources, "app-update.yml"));
  const expected = local ? { provider: "generic", url: "http://127.0.0.1:47831/" }
    : yaml(join(root, "apps/client/electron-builder.yml")).publish;
  for (const [key, value] of Object.entries(expected)) assert.equal(feed[key], value, "Wrong feed " + key);
  const archive = join(resources, "app.asar");
  const desktop = JSON.parse(extractFile(archive, "package.json").toString());
  assert.equal(desktop.version, version, "Packaged desktop version mismatch");
  assert.match(extractFile(archive, join(desktop.main)).toString(), /NsisUpdater/, "Missing bundled updater");
  assert.ok(extractFile(archive, join("out", "main", "backup-worker.js")).length, "Missing backup worker");
  verifyServer(join(resources, "server"));
  assert.ok(statSync(join(resources, "../LICENSES.chromium.html")).size);
}

export function verifyServer(server) {
  const pty = join(server, "node_modules/node-pty");
  const native = join(pty, "prebuilds/win32-x64");
  for (const script of ["server.mjs", "terminal-worker.mjs", "cli-worker.mjs"])
    assert.ok(statSync(join(server, script)).size, script);
  for (const file of ["package.json", "lib/index.js", "lib/windowsPtyAgent.js"])
    assert.ok(statSync(join(pty, file)).size, file);
  for (const file of ["conpty.node", "conpty_console_list.node", "pty.node", "winpty-agent.exe",
    "winpty.dll", "conpty/conpty.dll", "conpty/OpenConsole.exe"])
    assert.ok(statSync(join(native, file)).size, file);
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename)
  await verifyRelease(join(root, "release"), releaseVersion());
