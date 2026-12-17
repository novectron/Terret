import type { SessionSummary } from "@terret/protocol";

export function hasActiveStatus(status: SessionSummary["status"]) {
  return status === "working" || status === "starting" || status === "awaiting-input";
}
