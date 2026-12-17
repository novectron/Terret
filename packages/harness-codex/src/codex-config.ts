import type { ConfigLayer, ConfigReadResponse } from "./generated/protocol.ts";
import type { CodexRpc } from "./rpc.ts";

export function readCodexConfig(rpc: CodexRpc, cwd?: string): Promise<ConfigReadResponse>;
export function readCodexConfig(rpc: CodexRpc, cwd: string | undefined, options: { layers: true }): Promise<ConfigReadResponse & { layers: ConfigLayer[] }>;
export async function readCodexConfig(rpc: CodexRpc, cwd?: string, options?: { layers: true }) {
  const response = await rpc.call("config/read", { cwd, includeLayers: options?.layers }, AbortSignal.timeout(5000));
  return options ? { ...response, layers: response.layers ?? [] } : response;
}

export function writableUserLayer(layers: ConfigLayer[]) {
  return layers.find(layer => layer.name.type === "user" && !layer.name.profile && !layer.disabledReason);
}
