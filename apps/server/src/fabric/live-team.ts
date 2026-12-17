import type { Envelope, Host, Kernel, Result } from "@terret/acf-core";
import { ErrorCode, RpcError, type NotificationName, type NotificationOf } from "@terret/protocol";

export type Notify = <N extends NotificationName>(method: N, params: NotificationOf<N>) => void;
export type LiveTeam = { id: string; kernel: Kernel; host: Host; dispatch(envelope: Envelope): Result };
export function value(result: Result) {
  if (!result.ok) throw new RpcError(result.error.code === "not_found" ? ErrorCode.NotFound : ErrorCode.InvalidParams,
    result.error.message, { code: result.error.code });
  return result.value;
}
