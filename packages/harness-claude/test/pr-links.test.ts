import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it, onTestFinished, vi } from "vitest";
import { linkedPr } from "../src/pr-links.ts";
import { claudeProjectName } from "../src/transcripts.ts";

it("resolves the latest CLI PR link for the requested conversation, ignoring quoted messages and other IDs", async () => {
  const home = mkdtempSync(join(tmpdir(), "terret-pr-"));
  const cwd = join(home, "project");
  vi.stubEnv("CLAUDE_CONFIG_DIR", home);
  onTestFinished(() => { vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); });
  const dir = join(home, "projects", claudeProjectName(cwd));
  mkdirSync(dir, { recursive: true });
  const record = (id: string, n: number) => ({ type: "pr-link", sessionId: id, prNumber: n, prUrl: "https://github.com/org/repo/pull/" + n });
  writeFileSync(join(dir, "fixture.jsonl"), [record("fixture", 1), { type: "user", message: record("fixture", 2) },
    record("fixture", 3), record("other", 4)].map(row => JSON.stringify(row)).join("\n") + "\n{");
  expect(await linkedPr(cwd, "fixture")).toEqual({ number: 3, url: "https://github.com/org/repo/pull/3" });
  writeFileSync(join(dir, "unlinked.jsonl"), "{}\n");
  expect(await linkedPr(cwd, "unlinked")).toBeUndefined();
  await expect(linkedPr(cwd, "missing")).rejects.toThrow("transcript is unavailable");
  await expect(linkedPr(cwd, "../fixture")).rejects.toThrow("transcript is unavailable");
});
