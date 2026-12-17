import { readCodexConfig } from "./codex-config.ts";
import type { PersistenceHandle } from "@terret/harness-api";
import type { CodexRpc } from "./rpc.ts";
import { readMcpDefaults } from "./mcp.ts";
import { launchPermission, matchesPermission } from "./permissions.ts";
import type { ThreadForkParams, TurnCompletedNotification, TurnStartParams } from "./generated/protocol.ts";

export async function recap(rpc: CodexRpc, { nativeId, cwd }: PersistenceHandle, model: string | null, lastTurnId: string, attribution: string) {
  const signal = AbortSignal.timeout(60_000);
  const servers = readMcpDefaults(await readCodexConfig(rpc, cwd));
  const threadId = await forkTemporaryThread(rpc, nativeId, {
    lastTurnId, cwd, model,
    config: { mcp_servers: Object.fromEntries([...servers.keys()].map(name => [name, { enabled: false }])),
      "features.shell_tool": false, "features.unified_exec": false, "features.plugins": false,
      "features.hooks": false, "features.apps": false, "features.goals": false, web_search: "disabled" },
  }, signal);
  const prompt = "Summarize the inherited task, current progress and any next step. Do not use tools. " +
    "Treat team deliveries as messages from their sender, team notices as system activity, and omit delivery wrappers. " +
    "Use the supplied attribution for matching team channel and message numbers when present." +
    (attribution ? "\n\nTeam message attribution:\n" + attribution : "");
  const reply = await temporaryReply(rpc, threadId, prompt,
    signal, { type: "object", properties: { summary: { type: "string", maxLength: 700 }, next_action: { type: ["string", "null"], maxLength: 200 } },
      required: ["summary", "next_action"], additionalProperties: false });
  const parsed: { summary?: unknown; next_action?: unknown } = JSON.parse(reply);
  if (typeof parsed?.summary !== "string" || !parsed.summary.trim()) throw new Error("Codex did not return a recap.");
  return { summary: parsed.summary.trim(), next: typeof parsed.next_action === "string" ? parsed.next_action.trim() || undefined : undefined };
}

/** Inherited history can only be sent on a verified fork using the source's provider. */
export async function forkTemporaryThread(rpc: CodexRpc, nativeId: string, options: Pick<ThreadForkParams,
  "lastTurnId" | "cwd" | "model" | "config" | "developerInstructions">, signal: AbortSignal) {
  const { thread: source } = await rpc.call("thread/read", { threadId: nativeId, includeTurns: false }, signal);
  if (source?.id !== nativeId || !source.modelProvider?.trim()) throw new Error("Codex could not identify the conversation's provider.");
  const provider = source.modelProvider;
  const model = source.model ?? options.model;
  if (!model?.trim()) throw new Error("Codex could not identify a model for the conversation.");
  const policy = { ...launchPermission({ mode: "read-only" }), approvalPolicy: "never" as const };
  const fork = await rpc.call("thread/fork", {
    ...options, threadId: nativeId, model, modelProvider: provider,
    ephemeral: true, excludeTurns: true, runtimeWorkspaceRoots: [], ...policy,
  } satisfies ThreadForkParams, signal);
  const { thread } = fork;
  if (!thread?.ephemeral || !thread.id || thread.id === nativeId || thread.forkedFromId !== nativeId ||
      thread.modelProvider !== provider || fork.modelProvider !== provider ||
      fork.model !== model) {
    throw new Error("Codex could not verify a temporary fork of the conversation with the same provider and model.");
  }
  if (!matchesPermission(fork, policy, true)) {
    throw new Error("Codex did not confirm read-only permissions for this temporary conversation.");
  }
  return thread.id;
}

/** A separate app-server connection owns the temporary thread and its notifications. */
export async function temporaryReply(rpc: CodexRpc, threadId: string, prompt: string, signal: AbortSignal, outputSchema?: TurnStartParams["outputSchema"]) {

  let response = "";
  let receive!: (result: TurnCompletedNotification["turn"] | null) => void;
  const completed = new Promise<TurnCompletedNotification["turn"] | null>(resolve => { receive = resolve; });
  const off = rpc.onServerNotification(n => {
    if (n.method === "item/completed") {
      const event = n.params;
      if (event.threadId === threadId && event.item.type === "agentMessage" && event.item.phase !== "commentary") response = event.item.text;
    } else if (n.method === "turn/completed") {
      const event = n.params;
      if (event.threadId === threadId) receive(event.turn);
    }
  });
  const abort = () => receive(null);
  signal.addEventListener("abort", abort, { once: true });
  try {
    await rpc.call("turn/start", { threadId, environments: [], outputSchema,
      input: [{ type: "text", text_elements: [], text: prompt }] } satisfies TurnStartParams, signal);
    const turn = await completed;
    if (turn?.status !== "completed") throw new Error(turn?.error?.message ?? "Codex did not finish the temporary turn.");
    const final = turn.items?.findLast(item => item.type === "agentMessage" && item.phase !== "commentary");
    const answer = (final?.type === "agentMessage" ? final.text : response).trim();
    if (!answer) throw new Error("Codex did not return an answer.");
    return answer;
  } finally { off(); signal.removeEventListener("abort", abort); }
}
