import type { MemoryAction, MemoryControls } from "@terret/protocol";
import type { CodexRpc } from "./rpc.ts";

export async function codexMemory(rpc: CodexRpc, threadId: string | undefined, action: MemoryAction): Promise<MemoryControls> {
  if (action.kind === "reset") {
    await rpc.call("memory/reset", undefined, AbortSignal.timeout(10000));
  } else if (action.kind === "setMode") {
    if (!threadId) throw new Error("Open the thread to change its memory mode.");
    await rpc.call("thread/memoryMode/set", { threadId, mode: action.mode }, AbortSignal.timeout(10000));
  }
  const status = await rpc.call("memory/status", {}, AbortSignal.timeout(5000));
  return { ready: status.v2Ready, consolidatedThreads: status.v2ConsolidatedThreads, canReset: true, canSetMode: true };
}
