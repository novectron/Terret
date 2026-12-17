import { useUi } from "../state/ui.ts";

export type ChangesTarget = { kind: "turn"; turnId: string } | { kind: "commit"; commit: string }
  | { kind: "revision"; submissionId: string } | { kind: "uncommitted" | "index" | "base" };

export function changesKey(sessionId: string, target: ChangesTarget) {
  const id = target.kind === "turn" ? target.turnId : target.kind === "commit" ? target.commit :
    target.kind === "revision" ? target.submissionId : "";
  return JSON.stringify([sessionId, target.kind, id]);
}

export function showSessionChanges(sessionId: string, target: ChangesTarget) {
  useUi.getState().showChanges(changesKey(sessionId, target));
}
