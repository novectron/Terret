import { randomUUID } from "node:crypto";
import type { Item } from "@terret/protocol";

type Notice = Extract<Item, { kind: "notice" }>;

export function noticeItem(text: string, level: Notice["level"], details: Pick<Notice, "delegatedSessionId" | "delegationOutcome"> &
  Partial<Pick<Notice, "id" | "turnId">> = {}): Notice {
  const now = Date.now();
  const { id = randomUUID(), turnId = null, ...delegation } = details;
  return { id, turnId, kind: "notice", status: "completed", startedAt: now, completedAt: now, text, level, ...delegation };
}
