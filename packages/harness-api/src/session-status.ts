import type { SessionStatus } from "@terret/protocol";
import type { HarnessEvent } from "./types.ts";

export function activeStatus(waiting: boolean, working: boolean): SessionStatus {
  return waiting ? "awaiting-input" : working ? "working" : "idle";
}

export class StatusEvents {
  private status: SessionStatus = "starting";
  private readonly emit: (event: HarnessEvent) => void;
  constructor(emit: (event: HarnessEvent) => void) { this.emit = emit; }

  set(status: SessionStatus, message?: string, failedTurnId?: string) {
    if (this.status === status && !message) return;
    this.status = status;
    this.emit({ type: "session.status", status, ...(message && { message }), ...(failedTurnId && { failedTurnId }) });
  }
}
