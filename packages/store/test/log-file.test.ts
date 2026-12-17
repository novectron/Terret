import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { appendLog } from "../src/log-file.ts";

const limit = 10 * 1024 * 1024;
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "terret-log-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

it("counts UTF-8 bytes, appends at the boundary and replaces the single archive", () => {
  const dir = fixture();
  const file = join(dir, "terret-server.log");
  appendLog(file, "first\n");
  truncateSync(file, limit - 2);
  appendLog(file, "é");
  expect(readdirSync(dir)).toEqual(["terret-server.log"]);
  appendLog(file, "second\n");
  expect(statSync(file + ".1").size).toBe(limit);
  expect(readFileSync(file, "utf8")).toBe("second\n");
  truncateSync(file, limit);
  appendLog(file, "third\n");
  expect(readFileSync(file + ".1").subarray(0, 7).toString()).toBe("second\n");
  expect(readdirSync(dir).sort()).toEqual(["terret-server.log", "terret-server.log.1"]);
});

it("bounds an existing oversized file and a single oversized entry without splitting a character", () => {
  const file = join(fixture(), "logs", "terret-desktop.log");
  appendLog(file, "old\n");
  truncateSync(file, limit + 1);
  appendLog(file, "界".repeat(Math.ceil(limit / 3)));
  expect(statSync(file + ".1").size).toBe(limit);
  expect(statSync(file).size).toBeLessThanOrEqual(limit);
  const entry = readFileSync(file, "utf8");
  expect(entry.endsWith(" [truncated]\n")).toBe(true);
  expect(entry).not.toContain("�");
});

it("a logging failure does not interrupt the caller", () => {
  const blocker = join(fixture(), "file");
  writeFileSync(blocker, "");
  expect(() => appendLog(join(blocker, "terret-server.log"), "entry\n")).not.toThrow();
});
