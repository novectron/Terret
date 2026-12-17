import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { ClaudeActiveWork, claudeActiveRows } from "../src/active-work.ts";

it("uses the supervisor job id for native actions and the conversation id for deduplication", () => {
  const cwd = resolve("work");
  const rows = claudeActiveRows([
    { kind: "background", id: "s9ckw", sessionId: "conversation", cwd, state: "blocked", waitingFor: "permission prompt" },
    { kind: "background", id: "second", cwd, state: "working" },
    { kind: "interactive", sessionId: "interactive", cwd, status: "busy" },
    { kind: "background", id: "--option", cwd, state: "working" },
    { kind: "cloud", id: "cloud", cwd, state: "working" },
  ], { attach: true, logs: true, stop: true });
  expect(rows).toMatchObject([
    { nativeId: "conversation", actionId: "s9ckw", status: "blocked", working: false, detail: "Background session · permission prompt" },
    { nativeId: "second", actionId: "second", status: "working", working: true },
    { nativeId: "interactive", attach: false, logs: false, stop: false },
  ]);
  const adapter = new ClaudeActiveWork("claude.exe", []);
  expect(adapter.attach(rows[0]!)).toEqual({ executable: "claude.exe", args: ["attach", "s9ckw"] });
  expect(adapter.attach(rows[2]!)).toBeUndefined();
});

it("retries a failed native help probe and keeps the full log for host clipping", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "claude-active-"));
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
  const script = `
    const [command, flag] = process.argv.slice(1);
    if (command === "--help") {
      if (!require("node:fs").existsSync("available")) process.exit(1);
      console.log("  agents [options]\\n  logs <id>");
    } else if (command === "agents" && flag === "--help") console.log("  --json");
    else if (command === "agents") console.log(JSON.stringify([{ id: "worker", cwd: process.cwd(), kind: "background", state: "working" }]));
    else if (command === "logs") process.stdout.write("first line\\n" + "x".repeat(66_000));
  `;
  const adapter = new ClaudeActiveWork(process.execPath, ["-e", script, "--"]);
  await expect(adapter.list(cwd)).rejects.toThrow("could not complete");
  writeFileSync(join(cwd, "available"), "");
  const [work] = await adapter.list(cwd);
  expect(work).toMatchObject({ nativeId: "worker", logs: true });
  expect(await adapter.logs(work!, cwd)).toBe("first line\n" + "x".repeat(66_000));
});
