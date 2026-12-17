import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { releaseVersion } from "../apps/client/build/check-version.mjs";

// Before npm ci, accept only the builder's plain, two-space publish mapping.
export function checkFeed(config, repository) {
  assert.match(config, /^copyright: Copyright © \d{4} The Terret Authors$/m);
  const blocks = [...config.matchAll(/^publish:\r?\n((?:  [^\r\n]+(?:\r?\n|$))+)/gm)];
  assert.equal(blocks.length, 1, "Expected one publish mapping");
  const fields = blocks[0][1].split(/\r?\n/).filter(line => line && !line.startsWith("  #"));
  const [owner, repo] = repository.split("/");
  for (const [key, value] of Object.entries({ provider: "github", owner, repo })) {
    assert.deepEqual(fields.filter(line => line.startsWith("  " + key + ":")), ["  " + key + ": " + value],
      "Check publish." + key + " against " + repository);
  }
}

export function releaseNotes(log, version) {
  const lines = log.split(/\r?\n/);
  const start = lines.findIndex(line => line.trimEnd() === "## [" + version + "]");
  const body = lines.slice(start + 1);
  const end = body.findIndex(line => line.startsWith("## "));
  const notes = body.slice(0, end < 0 ? undefined : end).join("\n").trim();
  assert.ok(start >= 0 && notes, "Add release notes under ## [" + version + "] in CHANGELOG.md.");
  return notes;
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const version = releaseVersion();
  checkFeed(readFileSync("apps/client/electron-builder.yml", "utf8"), process.env.GITHUB_REPOSITORY);
  writeFileSync(process.argv[2], releaseNotes(readFileSync("CHANGELOG.md", "utf8"), version));
}
