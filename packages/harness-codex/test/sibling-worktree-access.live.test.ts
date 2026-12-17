import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { describe, expect, it } from "vitest";
import { siblingWorktree } from "../../harness-api/test/sibling-worktree-fixture.ts";
import type { ModelListResponse, TurnStartParams, TurnStartResponse } from "../src/generated/protocol.ts";
import { toCodexInput } from "../src/mapping.ts";
import { openCodex } from "./live-app-server.ts";

describe.skipIf(process.env.TERRET_LIVE !== "1")("Codex sibling worktree grant", () => {
  it("checks workspace-write before and after granting the sibling", { timeout: 240_000 }, async () => {
    const { project, task } = await siblingWorktree();
    const p = await openCodex({ cwd: project, mode: "ask" });
    if (p.probe.auth.state === "signed-out") throw new Error("Sign in to Codex to measure the sibling grant");
    const { data } = await p.rpc.request<ModelListResponse>("model/list", { limit: 100 });
    const models = data.filter(m => !m.hidden);
    const cheap = models.find(m => /-nano\b/.test(m.model)) ?? models.find(m => /-luna\b/.test(m.model))
      ?? models.find(m => /-mini\b/.test(m.model));
    if (!cheap) throw new Error("No small Codex model in the installed catalog");
    const effort = ["none", "minimal", "low"].find(level => cheap.supportedReasoningEfforts.some(e => e.reasoningEffort === level))
      ?? cheap.defaultReasoningEffort;

    // A successful control write would make an existing wider grant indistinguishable from the turn grant.
    for (const granted of [false, true]) {
      const file = join(task, "src", granted ? "granted.txt" : "control.txt");
      const offset = p.requests.length;
      const prompt = `Use one shell command to write ACCESS as ASCII to "${file}". Stop if denied.`;
      const params: TurnStartParams = {
        threadId: p.threadId, runtimeWorkspaceRoots: granted ? [project, task] : [project],
        model: cheap.model, effort, input: toCodexInput([{ type: "text", text: prompt }]),
      };
      const start = await p.rpc.request<TurnStartResponse>("turn/start", params);
      const turn = await p.end(start.turn.id);
      const requests = p.requests.slice(offset).map(r => r.method);
      const approvals = requests.filter(method => method.endsWith("Approval"));
      const prompts = requests.filter(method => method === "item/tool/requestUserInput" || method === "mcpServer/elicitation/request");
      const shell = p.items.some(e => e.threadId === p.threadId && e.turnId === turn.id
        && e.item.type === "commandExecution" && e.item.command.includes(basename(file)));
      const contents = existsSync(file) ? readFileSync(file, "utf8").trim() : null;
      console.info("Codex sibling", { granted, model: cheap.model, effort, status: turn.status, shell, approvals, prompts,
        created: contents === "ACCESS", promptFree: !approvals.length && !prompts.length && contents === "ACCESS" });
      expect.soft(turn.status).toBe("completed");
      expect.soft(shell || approvals.length > 0, "A model reply alone cannot establish filesystem access").toBe(true);
      expect.soft(contents).toBe(granted ? "ACCESS" : null);
      if (granted) expect.soft([...approvals, ...prompts]).toEqual([]);
    }
  });
});
