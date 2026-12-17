import { errorText } from "../../shared/error-text.ts";
import type { HarnessInfo, HarnessProbe } from "@terret/protocol";
import { useState } from "react";
import { useConnection } from "../state/connection.ts";
import { ExternalLink } from "../ui/ExternalLink.tsx";
import { Button, FormRow } from "../ui/primitives.tsx";
import { openMaintenance } from "./cli-terminal.ts";

export function CliMaintenance({ harness, probe, cwd, onOpened, mode, beforeOpen, sessionId }: {
  harness: HarnessInfo; probe?: HarnessProbe; cwd?: string | null; onOpened?(): void; mode?: "settings" | "onboarding" | "composer"; sessionId?: string;
  beforeOpen?(): Promise<HarnessProbe | undefined>;
}) {
  const fallback = useConnection(s => s.server?.dataDir);
  const directory = cwd ?? fallback;
  const [error, setError] = useState<string>();
  const [opening, setOpening] = useState(false);
  if (mode !== "settings" && probe?.installed && !probe.setup?.prerequisite?.required) return null;
  const canMaintain = (candidate: HarnessProbe) => !candidate.installed && !!candidate.setup?.command?.length;
  const showAction = probe && canMaintain(probe);
  const prerequisite = probe?.setup?.prerequisite;
  const run = async () => {
    if (!directory || !probe) return;
    setOpening(true);
    setError(undefined);
    try {
      const checked = beforeOpen ? await beforeOpen() : probe;
      if (!checked || checked.installed !== probe.installed || !canMaintain(checked)) return;
      await openMaintenance(harness, checked, directory, sessionId);
      onOpened?.();
    }
    catch (err) { setError(errorText(err)); }
    finally { setOpening(false); }
  };
  const instructions = probe?.installed === false && harness.installInstructionsUrl;
  if (!showAction && !prerequisite && !probe?.setup?.hint && !instructions) return null;
  const link = instructions && <ExternalLink href={instructions}>Install instructions</ExternalLink>;
  const actions = <>
    {prerequisite && <ExternalLink href={prerequisite.url}>{prerequisite.label}</ExternalLink>}
    {mode === "composer" && !prerequisite?.required && link}
    {showAction && <Button variant="gray" disabled={opening || !directory} onClick={() => void run()}>Install in terminal</Button>}
    {mode !== "composer" && link}
    {error && <span role="alert">{error}</span>}
  </>;
  if (mode === "composer") return actions;
  const content = <div className="cli-maintenance">
    {probe?.setup?.hint && <span>{probe.setup.hint}</span>}
    {prerequisite && <span>{prerequisite.message}</span>}
    {actions}
  </div>;
  return mode ? <FormRow label="Installation" stacked={!!probe?.setup?.hint}>{content}</FormRow> : content;
}
