import type { HarnessSession } from "@terret/harness-api";
import { ErrorCode, RpcError, type UserInput } from "@terret/protocol";
import { resolveInputAttachments, type TurnQueueRow } from "@terret/store";
import type { Host } from "./turn-queue-state.ts";

export function sendNative(host: Host, dataDir: string, live: HarnessSession, row: TurnQueueRow, input: UserInput, team: boolean, steerTurn?: string | null) {
  const options = { clientMessageId: row.clientMessageId, ...team && { origin: row.origin } };
  return host.startNativeTurn(row, live, async beforeDispatch => {
    input = host.prepareInput?.(row.sessionId, input) ?? input;
    if (steerTurn) {
      if (!live.steer) throw new RpcError(ErrorCode.InvalidRequest, "This harness can't steer a running turn");
      const itemId = await live.steer(resolveInputAttachments(dataDir, input), { ...options, expectedTurnId: steerTurn, beforeDispatch });
      return { kind: "steer" as const, itemId };
    }
    if (row.operation === "compact") {
      if (!live.compact) throw new RpcError(ErrorCode.InvalidRequest, "This harness can't compact");
      await live.compact({ ...options, instructions: row.compactInstructions ?? undefined, beforeDispatch });
      return { kind: "compact" as const };
    }
    const { turnId } = await live.send(resolveInputAttachments(dataDir, input), { ...options, beforeDispatch });
    return { kind: "send" as const, turnId };
  });
}
