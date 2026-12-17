import { errorText } from "../../shared/error-text.ts";
import type { CliSettings, HarnessInfo, HarnessProbe, ReleaseCheck } from "@terret/protocol";
import { useRequest } from "../state/use-request.ts";
import { useWorkspace } from "../state/workspace.ts";
import { useState } from "react";
import { useConnection } from "../state/connection.ts";
import { ExternalLink } from "../ui/ExternalLink.tsx";
import { Button, FormRow } from "../ui/primitives.tsx";
import { openMaintenance } from "./cli-terminal.ts";
import { newerVersionNote } from "./diagnostics.ts";

export function CliMaintenance({ harness, probe, cwd, cli, onOpened, mode, beforeOpen, sessionId }: {
  harness: HarnessInfo; probe?: HarnessProbe; cwd?: string | null; onOpened?(): void; mode?: "settings" | "onboarding"; sessionId?: string;
  cli?: CliSettings; beforeOpen?(): Promise<HarnessProbe | undefined>;
}) {
  const fallback = useConnection(s => s.server?.dataDir);
  const directory = cwd ?? fallback;
  const [error, setError] = useState<string>();
  const [opening, setOpening] = useState(false);
  const busy = useWorkspace(s => Object.values(s.sessions).some(session =>
    session.harness === harness.id && (session.busy || session.status === "working" || session.status === "starting" || session.status === "awaiting-input")));
  const minimum = probe?.versionStatus === "below-minimum" ? probe.testedVersions?.minimum : undefined;
  if (mode !== "settings" && (!probe || probe.installed && !minimum && !probe.setup?.prerequisite?.required)) return null;
  const canMaintain = (candidate: HarnessProbe) => !!candidate.setup?.command?.length && (
    !candidate.installed || candidate.setup.prerequisite?.required || candidate.versionStatus === "below-minimum" || mode === "settings");
  const showAction = probe && canMaintain(probe);
  const prerequisite = probe?.setup?.prerequisite;
  const run = async () => {
    if (!directory || !probe) return;
    setOpening(true);
    setError(undefined);
    try {
      const checked = beforeOpen ? await beforeOpen() : probe;
      const saved = beforeOpen ? useConnection.getState().settings?.agents[harness.id] : cli;
      if (!checked || checked.installed !== probe.installed || !canMaintain(checked)) return;
      await openMaintenance(harness, checked, directory, saved, sessionId);
      onOpened?.();
    }
    catch (err) { setError(errorText(err)); }
    finally { setOpening(false); }
  };
  const newer = mode === "settings" ? newerVersionNote(probe) : undefined;
  const instructions = probe?.installed === false && harness.installInstructionsUrl;
  const settings = mode === "settings" && probe?.installed;
  const check = settings && probe.setup?.updateChannel;
  const guidance = settings && !showAction && probe.setup?.updateUrl;
  const result = settings && probe.setup?.updateResult;
  if (!showAction && !prerequisite && !newer && !probe?.setup?.hint && !minimum && !instructions && !guidance && !check && !result) return null;
  const content = <div className="cli-maintenance">
    {minimum && <span>Requires version {minimum} or later.</span>}
    {newer && <span>{newer}</span>}
    {probe?.setup?.hint && <span>{probe.setup.hint}</span>}
    {prerequisite && <>
      <span>{prerequisite.message}</span>
      <ExternalLink href={prerequisite.url}>{prerequisite.label}</ExternalLink>
    </>}
    {check && <UpdateCheck key={JSON.stringify([check, probe.path, probe.version])} id={harness.id} />}
    {showAction && busy && probe.installed && <span>Wait for this harness to finish its work before updating.</span>}
    {showAction && <Button variant="gray" disabled={opening || !directory || busy && probe.installed} onClick={() => void run()}>
      {probe?.installed ? "Update" : "Install"} in terminal
    </Button>}
    {instructions && <ExternalLink href={instructions}>Install instructions</ExternalLink>}
    {guidance && <ExternalLink href={guidance}>Update instructions</ExternalLink>}
    {result && <span role="status">{{ updated: "Update verified.", unchanged: "Installed version unchanged.",
      failed: "Update failed. Check the terminal output and try again.", unconfirmed: "Could not verify the installed version." }[result]}
      {result === "updated" && probe.setup?.restartNote && " " + probe.setup.restartNote}</span>}
    {error && <span role="alert">{error}</span>}
  </div>;
  return mode ? <FormRow label={probe?.installed && !prerequisite?.required ? "Updates" : "Installation"}
    stacked={!!(check || probe?.setup?.hint || newer || result)}>{content}</FormRow> : content;
}

function UpdateCheck({ id }: { id: string }) {
  const client = useConnection(s => s.client);
  const [result, setResult] = useState<ReleaseCheck>();
  const [refresh, check] = useState(0);
  useRequest([client, id, refresh], () => client?.request("harness.checkForUpdates", { harness: id, refresh: refresh > 0 }),
    setResult, () => setResult({ status: "unknown" }));
  return <>
    <span role="status">{!result ? "Checking for updates…" : result.status === "available" ? "Version " + result.version + " available" :
      result.status === "current" ? "Up to date" : "Could not check for updates."}</span>
    <Button disabled={!result || !client} onClick={() => { setResult(undefined); check(n => n + 1); }}>Check for updates</Button>
  </>;
}
