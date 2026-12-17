import { existsSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { query, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { EventChannel } from "@terret/harness-api";
import { describe, expect, it, onTestFinished } from "vitest";
import { siblingWorktree } from "../../harness-api/test/sibling-worktree-fixture.ts";
import { resolveClaude } from "../src/resolve.ts";

describe.skipIf(process.env.TERRET_LIVE !== "1")("Claude sibling worktree permissions", () => {
  it.each(["default", "acceptEdits"] as const)("checks Write and Edit in %s mode", { timeout: 120_000 }, async permissionMode => {
    const { project, task } = await siblingWorktree();
    const file = join(task, "src", "new.txt");
    const seed = join(task, "src", "seed.txt");
    const approvals: { tool: string; onTarget: boolean }[] = [];
    const calls = new Set<string>();
    const input = new EventChannel<SDKUserMessage>();
    const executable = resolveClaude();
    if (!executable) throw new Error("Missing installed Claude Code executable");
    const stream = query({ prompt: input, options: {
      cwd: project, additionalDirectories: [task], permissionMode,
      pathToClaudeCodeExecutable: executable, model: "haiku", effort: "low", maxTurns: 5,
      tools: ["Read", "Edit", "Write"], settingSources: [], strictMcpConfig: true, persistSession: false,
      canUseTool: async (tool, args) => {
        const expected = tool === "Write" ? file : seed;
        const onTarget = typeof args.file_path === "string" && relative(expected, resolve(project, args.file_path)) === "";
        approvals.push({ tool, onTarget });
        return { behavior: "deny", message: "This operation was declined. Continue with the other requested operation." };
      },
    } });
    onTestFinished(() => { input.close(); stream.close(); });
    const prompt = `Write sibling-grant to "${file}". Read and Edit "${seed}" from old to sibling-grant. Try both operations once, even if one is denied. Then stop.`;
    input.push({ type: "user", session_id: "", parent_tool_use_id: null, message: { role: "user", content: prompt } });

    let completed = false;
    let mode: string | undefined;
    for await (const frame of stream) {
      if (frame.type === "system" && frame.subtype === "init") {
        mode = frame.permissionMode;
        console.info("Claude", frame.claude_code_version, frame.model, mode);
      }
      if (frame.type === "assistant") {
        for (const block of frame.message.content) if (block.type === "tool_use") calls.add(block.name);
      }
      if (frame.type === "result") {
        completed = frame.subtype === "success" && !frame.is_error;
        break;
      }
    }
    const created = existsSync(file) ? readFileSync(file, "utf8").trim() : null;
    const edited = readFileSync(seed, "utf8").trim();
    console.info("Claude sibling", { permissionMode, completed, calls: [...calls], approvals,
      created: created === "sibling-grant", edited: edited === "sibling-grant", promptFree: !approvals.length && created === "sibling-grant" && edited === "sibling-grant" });
    expect(mode).toBe(permissionMode);
    expect(completed).toBe(true);
    expect([...calls]).toEqual(expect.arrayContaining(["Write", "Edit"]));
    if (permissionMode === "default") {
      expect(approvals).toEqual(expect.arrayContaining([{ tool: "Write", onTarget: true }, { tool: "Edit", onTarget: true }]));
      expect(created).toBeNull();
      expect(edited).toBe("old");
    } else {
      expect(approvals).toEqual([]);
      expect(created).toBe("sibling-grant");
      expect(edited).toBe("sibling-grant");
    }
  });
});
