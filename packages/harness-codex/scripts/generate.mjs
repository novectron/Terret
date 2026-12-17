import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { join, resolve } from "node:path";
import { bundle } from "./bundle.ts";
import { resolveCodex } from "../src/resolve.ts";

const output = resolve("src/generated");
const version = readFileSync(join(output, "VERSION"), "utf8").trim();
const cli = resolveCodex();
if (!cli) throw new Error("Install " + version + " before generating the protocol.");
const env = { ...process.env, ...cli.env };
const actual = execFileSync(cli.file, ["--version"], { encoding: "utf8", env }).trim();
if (actual !== version) throw new Error("Expected " + version + ", found " + actual);
const work = mkdtempSync(resolve(".protocol-"));
const raw = join(work, "raw"), next = join(work, "next"), prior = join(work, "prior");
try {
  execFileSync(cli.file, ["app-server", "generate-ts", "--experimental", "--out", raw], { stdio: "inherit", env });
  const files = new Map();
  for (const path of readdirSync(raw, { recursive: true })) {
    if (path.endsWith(".ts")) files.set(path.replaceAll("\\", "/"), readFileSync(join(raw, path), "utf8").replaceAll("\r\n", "\n"));
  }
  const { source, declarations } = bundle(files);
  if (stripTypeScriptTypes(source).replace(/^\/\/.*$/gm, "").trim()) throw new Error("Generated runtime code");
  mkdirSync(next);
  writeFileSync(join(next, "protocol.ts"), source);
  writeFileSync(join(next, "VERSION"), version + "\n");
  // Compare in both directions, including types the adapter doesn't import yet.
  const checks = ["import type * as Protocol from './next/protocol.ts';", "type Check<T extends true> = T;"];
  for (const [path, type] of declarations) {
    const original = "import('./raw/" + path + "')." + type.split(".")[1];
    const merged = "Protocol." + type;
    checks.push("type Test" + checks.length + " = Check<[ " + original + ", " + merged + " ] extends [ " + merged + ", " + original + " ] ? true : false>;");
  }
  writeFileSync(join(work, "check.ts"), checks.join("\n"));
  execFileSync(process.execPath, [resolve("../../node_modules/typescript/bin/tsc"), "--ignoreConfig", "--noEmit", "--strict",
    "--skipLibCheck", "--module", "esnext", "--moduleResolution", "bundler", "--allowImportingTsExtensions",
    "--erasableSyntaxOnly", join(work, "check.ts")], { stdio: "inherit" });
  console.log("Verified " + declarations.size + " definitions from " + version);
  renameSync(output, prior);
  try { renameSync(next, output); }
  catch (error) { renameSync(prior, output); throw error; }
} finally {
  if (existsSync(output)) rmSync(work, { recursive: true, force: true, maxRetries: 4 });
}
