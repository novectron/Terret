import { cursorPages } from "@terret/harness-api";
import type { CodexRpc } from "./rpc.ts";

export async function* listModels(rpc: CodexRpc, signal?: AbortSignal) {
  const pages = cursorPages(cursor => rpc.call("model/list", { cursor, limit: 100 }, signal));
  for await (const page of pages) yield* page;
}
