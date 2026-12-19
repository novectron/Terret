import type { OpenCodeClient } from "@opencode/client";
import { messages } from "./history.ts";

export const steerVersion = "2.6.1";
export const steerId = (dispatch: string) => "msg_terret_" + dispatch;

// A message in the inbox is accepted but has not yet entered an execution.
export async function checkSteer(api: OpenCodeClient, sessionID: string, dispatch: string, turn: string) {
  const ref = { sessionID };
  const id = steerId(dispatch);
  const [info, inbox] = await Promise.all([api.session.get(ref), api.session.inbox.list(ref)]);
  if (inbox.some(item => item.id === id)) return "pending" as const;
  let active: string | undefined;
  for (const row of await messages(api, info)) {
    if (row.type === "idle") active = undefined;
    if (row.type !== "user") continue;
    if (row.metadata?.terretSteer !== true) active = row.id;
    if (row.id === id && row.metadata?.terretSteer === true && row.metadata.terretDispatch === dispatch)
      return active === turn ? "delivered" as const : "other" as const;
  }
  return "unknown" as const;
}
