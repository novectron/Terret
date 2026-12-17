import { mapToolCall, renderToolResult } from "@terret/acf-agent";
import { createHost, type ChecksState, type Kernel, type WorkSnapshot } from "../src/index.ts";

export type ToolCallOptions = {
  key?: string; turnId?: string; turnThreads?: readonly string[]; threadlessStart?: boolean;
  snapshot?: WorkSnapshot; checksState?: ChecksState;
};

export function testToolHost(kernel: Pick<Kernel, "dispatch">) {
  return {
    ...createHost(kernel),
    callTool(agent: string, name: string, args: unknown, options: ToolCallOptions = {}) {
      const mapped = mapToolCall(name, args, options.turnThreads, options.threadlessStart);
      if ("error" in mapped) return renderToolResult({ ok: false, error: mapped.error });
      const { op } = mapped;
      const { key, turnId, snapshot, checksState } = options;
      const input = op === "claim" || op === "submit" ? { ...mapped.args, turnId, ...op === "submit" && { snapshot, checksState } } : mapped.args;
      return renderToolResult(kernel.dispatch({ actor: { kind: "agent", id: agent }, op, args: input, key }));
    },
  };
}
