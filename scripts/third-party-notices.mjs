import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { posix, resolve } from "node:path";

process.chdir(resolve(import.meta.dirname, ".."));
const read = file => readFileSync(file, "utf8").replace(/\r\n?/g, "\n");
const { packages } = JSON.parse(read("package-lock.json"));
const components = new Map();

function include(dir, bundledVersion) {
  const pkg = packages[dir];
  if (!pkg) throw Error("Missing lock entry for " + dir);
  if (pkg.link) return;
  const { name, version, license } = JSON.parse(read(dir + "/package.json"));
  if (version !== pkg.version) throw Error("Version mismatch for " + name);
  components.set(name + "@" + (bundledVersion ?? version), { dir, license: license || pkg.license, name });
}

function bundledModule(id) {
  // Bundlers resolve junctions, so the checkout prefix may differ.
  const match = id.replaceAll("\\", "/").match(/(?:^|\/)((?:(?:apps|packages)\/[^/]+\/)?(?:node_modules\/(?:@[^/]+\/)?[^/]+\/?)+)/);
  if (match) include(match[1].replace(/\/$/, ""));
}

const { outputs } = JSON.parse(read("apps/server/dist/metafile.json"));
for (const output of Object.values(outputs)) {
  for (const [id, input] of Object.entries(output.inputs))
    if (input.bytesInOutput) bundledModule(id);
}
for (const target of ["main", "preload", "renderer"])
  for (const id of JSON.parse(read("apps/client/out/" + target + "-modules.json"))) bundledModule(id);

// Only production packages installed alongside the Electron app ship as a tree.
const seen = new Set();
function runtime(dir) {
  if (seen.has(dir)) return;
  seen.add(dir);
  if (dir !== "apps/client") include(dir);
  const pkg = packages[dir];
  for (const name of Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies })) {
    let base = dir;
    while (true) {
      const child = posix.join(base, "node_modules", name);
      if (packages[child]) {
        runtime(child);
        break;
      }
      if (base === ".") {
        if (!pkg.optionalDependencies?.[name]) throw Error("Missing " + name);
        break;
      }
      base = posix.dirname(base);
    }
  }
}
runtime("apps/client");
include("node_modules/electron");
include("node_modules/node-pty");

// mermaidFrame embeds the upstream bundle verbatim. Its source map identifies
// the bundled versions, which can differ from the installed license copies.
include("node_modules/mermaid");
const { sources } = JSON.parse(read("node_modules/mermaid/dist/mermaid.min.js.map"));
for (const source of new Set(sources.map(path => path.split(".pnpm/")[1]?.split("/")[0]))) {
  if (!source) continue;
  const [, name, version] = source.match(/^(.+?)@([\d.]+)/);
  if (name === "fastdom") {
    components.set("fastdom@" + version, { name, license: "MIT" });
  } else {
    include("node_modules/" + name.replace("+", "/"), version);
  }
}

// These MIT packages omit the license file from their npm archives.
// Use the MIT grant from Electron with the upstream copyright attribution.
function mitNotice(dir, name) {
  let holder;
  if (["@opencode/client", "@opencode/protocol", "@opencode/schema"].includes(name)) {
    // https://github.com/anomalyco/opencode/blob/dev/LICENSE
    holder = "2025 opencode";
  } else if (name === "fastdom") {
    holder = "Wilson Page";
  } else if (["remark-math", "rehype-katex", "lazy-val"].includes(name)) {
    holder = JSON.parse(read(dir + "/package.json")).author.split(" (")[0];
  } else {
    throw Error("Missing license text for " + name);
  }
  const mit = read("node_modules/electron/LICENSE");
  return "Copyright (c) " + holder + "\n\n" + mit.slice(mit.indexOf("Permission is hereby granted"));
}

const sections = [`Terret third-party notices
==========================

These components retain their own licenses. The Claude Agent SDK
(@anthropic-ai/claude-agent-sdk) is subject to Anthropic's terms and
is not covered by Terret's license. Terret excludes the SDK platform
packages and does not ship the Claude Code executable. It runs the
user's installed claude command. Chromium notices ship alongside
Terret.exe in LICENSES.chromium.html.

Logo credits
------------
Wikimedia Commons: Claude AI symbol.svg (CC0), OpenAI logo 2025 (symbol).svg
(public domain, used for Codex) and the arch from Google Antigravity Logo.svg
(public domain).
OpenCode: packages/identity/mark.svg from github.com/anomalyco/opencode
(MIT, see the OpenCode license below).`];

for (const id of [...components.keys()].sort()) {
  const { dir, name, license } = components.get(id);
  const files = !dir ? [] : name === "electron" ? ["dist/LICENSE"] : readdirSync(dir).filter(file =>
    /^(licen[cs]e(?:-mpl|-mit)?|copying|notice|third_party_notices)(?:\.md|\.txt)?$/i.test(file)).sort();
  const terms = files.map(file => read(dir + "/" + file)).join("\n\n") || (license === "MIT" && mitNotice(dir, name));
  if (!terms) throw Error("Missing license text for " + id);
  let label = license;
  if (name === "khroma") label = "MIT";
  if (name === "@anthropic-ai/claude-agent-sdk") label = "Anthropic terms (LICENSE.md)";
  if (!label) throw Error("Missing license for " + id);
  sections.push(id + "\nLicense: " + label + "\n\n" + terms.trim().replace(/[ \t]+$/gm, ""));
}

sections.push("WinPTY (bundled with node-pty)\nLicense: MIT\n\n" + read("node_modules/node-pty/deps/winpty/LICENSE").trim());
// Windows Terminal 1.23 supplies both binaries in node-pty 1.1.0.
// https://github.com/microsoft/terminal/tree/release-1.23 (LICENSE and NOTICE.md)
sections.push("ConPTY and OpenConsole (Windows Terminal 1.23)\nLicense: MIT\n\n" +
  read("scripts/conpty-license.txt").trim() + "\n\n" + read("scripts/conpty-notices.txt").trim());

const output = sections.join("\n\n" + "=".repeat(72) + "\n\n") + "\n";
const file = "THIRD-PARTY-NOTICES.txt";
if (process.argv.includes("--check")) {
  if (read(file) !== output) throw Error("Run node scripts/third-party-notices.mjs to refresh notices");
} else {
  writeFileSync(file, output);
}
console.log(components.size + " packages plus WinPTY and ConPTY/OpenConsole");
