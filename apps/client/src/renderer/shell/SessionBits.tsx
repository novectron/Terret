import { Switch } from "../ui/primitives.tsx";
import type { SessionStatus } from "@terret/protocol";
import { WorkingIndicator } from "../ui/WorkingIndicator.tsx";

import { useWorkspace } from "../state/workspace.ts";
import { useConnection } from "../state/connection.ts";

export const harnessName = (id: string) => useWorkspace.getState().harnesses.find(h => h.id === id)?.displayName
  ?? useConnection.getState().settings?.acpAgents[id]?.displayName ?? id;
export const NO_FOLDER = "No folder";

export function AutoResumeSwitch({ checked, change }: { checked: boolean; change(value: boolean): void }) {
  return <label className="auto-resume-checkbox">Resume automatically when the usage limit resets
    <Switch checked={checked} onChange={e => change(e.target.checked)} />
  </label>;
}

export function StatusIndicator({ status, pending = 0, harness }: { status: SessionStatus; pending?: number; harness: string }) {
  if (pending > 0 || status === "awaiting-input") return <span className="status-dot" data-state="attention" title="Needs your input" />;
  if (status === "working") return <WorkingIndicator sidebar harness={harness} />;
  if (status === "starting") return <span className="spinner" role="img" aria-label="Starting" title="Starting" />;
  if (status === "error") return <span className="status-dot" data-state="error" title="Error" />;
  return null;
}
