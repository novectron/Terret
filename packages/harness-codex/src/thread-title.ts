import { cleanTitle, TITLE_PROMPT } from "@terret/harness-api";
import type { CodexRpc } from "./rpc.ts";

export async function sampleTitle(rpc: CodexRpc, threadId: string, turnId: string) {
  const { text } = await rpc.call("thread/sample", {
    threadId, expectedTurnId: turnId, effort: "low", disableMcp: true, prompt: TITLE_PROMPT,
  });
  return cleanTitle(text);
}

export async function setThreadName(rpc: CodexRpc, threadId: string, name: string) {
  await rpc.call("thread/name/set", { threadId, name });
}
