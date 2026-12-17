import { SettingInput } from "./SettingsFields.tsx";
import { useShallow } from "zustand/react/shallow";
import { isHarnessReady, type CliSettings, type HarnessInfo, type Settings } from "@terret/protocol";
import { useEffect, useState } from "react";
import { useConnection } from "../state/connection.ts";
import { useWorkspace } from "../state/workspace.ts";
import { PathText, Button, FormRow } from "../ui/primitives.tsx";
import { CliSignIn } from "./CliSignIn.tsx";
import { CliMaintenance } from "./CliMaintenance.tsx";
import { PrivateValue } from "../ui/Disclosure.tsx";
import { useHomeDir, displayPath } from "../ui/path-display.ts";
import { displayVersion } from "./diagnostics.ts";

export function AgentSettings({ agents, acpAgents, editAcp, onEdit, onTerminal, onNative, beforeOpen, compact = false }: {
  agents: Settings["agents"];
  acpAgents?: Settings["acpAgents"];
  editAcp?(id?: string): void;
  compact?: boolean;
  onEdit?(id: string, change: Partial<CliSettings>): Promise<boolean>;
  onTerminal(): void;
  beforeOpen?(): Promise<boolean>;
  onNative?(harness: HarnessInfo): void;
}) {
  const { harnesses, probes, loaded, probesChecked, refreshProbes } = useWorkspace(useShallow(s => ({ harnesses: s.harnesses, probes: s.probes, loaded: s.loaded, probesChecked: s.probesChecked, refreshProbes: s.refreshProbes })));
  const client = useConnection(s => s.client);
  const home = useHomeDir();
  const [checking, setChecking] = useState(false);
  useEffect(() => {
    if (!client) return;
    const refresh = () => { void refreshProbes(); };
    refresh();
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [client, refreshProbes]);

  function renderHarness(h: HarnessInfo) {
    const probe = probes[h.id];
    const cli = agents[h.id] ?? { executable: "", extraArgs: "" };
    const checkedAction = beforeOpen && (async () => {
      if (!await beforeOpen()) return;
      const saved = useConnection.getState().settings?.agents[h.id];
      const checked = await refreshProbes(h.id);
      const current = useConnection.getState().settings?.agents[h.id];
      if (saved?.executable === current?.executable && saved?.extraArgs === current?.extraArgs) return checked;
    });
    const version = displayVersion(probe?.version);
    const signedIn = probe?.auth.state === "signed-in";
    const ready = probe && isHarnessReady(probe);
    const account = !compact && signedIn && probe.auth.account;
    const showLogin = !probe?.setup?.prerequisite?.required &&
      (probe?.terminalLogin || probe?.auth.state === "signed-out" || !compact && signedIn && h.terminalCommands.login.length > 0);
    const custom = acpAgents?.[h.id];
    return <section key={h.id} aria-label={h.displayName}>
      <h4 className="form-group-title">{h.displayName}</h4>
      <div className="form-group selectable">
        <FormRow label="Status" stacked>
          <div className="cli-status" role="status">
            {probe ? probe.installed ? "Installed" + (version ? " · " + version : "") : "Not installed" : probesChecked && !checking ? "Status unavailable" : "Checking…"}
            {probe?.installed && (signedIn ? " · Signed in" : ready ? " · Ready" : probe.auth.state === "signed-out" ? " · Signed out" : " · Sign-in status unknown")}
            {!compact && probe?.installed && probe.versionStatus !== "newer-than-tested" && displayVersion(probe.testedVersions?.latest) &&
              <div>Last tested {displayVersion(probe.testedVersions?.latest)}</div>}
            {probe?.error && !ready && <div>{probe.error}</div>}
            {!compact && home && probe?.path && <div className="mono"><PathText path={displayPath(probe.path, home)} /></div>}
          </div>
        </FormRow>
        <CliMaintenance harness={h} probe={probe} mode={compact ? "onboarding" : "settings"} cli={agents[h.id]} beforeOpen={checkedAction} onOpened={onTerminal} />
        {probe?.installed && (account || showLogin) && <FormRow label="Account">
          <div className="cli-account-actions">
            {account && <PrivateValue value={account} harness={h.displayName} compactLabel />}
            {showLogin && <CliSignIn harness={h} cli={cli} beforeOpen={checkedAction} onOpened={onTerminal}
              signedIn={signedIn} compactLabel />}
          </div>
        </FormRow>}
        {custom && editAcp && <FormRow label="ACP agent"><Button variant="gray" onClick={() => editAcp(h.id)}>Edit…</Button></FormRow>}
        {!compact && !custom && onEdit && <>
          <FormRow label="Binary path">
            <SettingInput className="settings-name" aria-label={h.displayName + " binary path"} placeholder="Find automatically"
              value={home && cli.executable ? displayPath(cli.executable, home) : ""} disabled={!home && !!cli.executable}
              save={value => onEdit(h.id, { executable: value.replace(/^~(?=[\\/]|$)/, () => home ?? "~") })} />
          </FormRow>
          <FormRow label="Extra arguments" help="Quote values that contain spaces.">
            <SettingInput className="settings-name" aria-label={h.displayName + " extra arguments"}
              value={cli.extraArgs ?? ""} save={extraArgs => onEdit(h.id, { extraArgs })} />
          </FormRow>
          {onNative && h.nativeSettings && <FormRow label="CLI settings">
            <Button variant="gray" onClick={() => onNative(h)}>Open CLI settings</Button>
          </FormRow>}
        </>}
      </div>
    </section>;
  }

  return <>
    <div className="settings-agents-heading"><h3 className="form-group-title">Harnesses</h3>
      {!!harnesses.length && <Button disabled={checking || !client} onClick={async () => {
        setChecking(true);
        try { if (!beforeOpen || await beforeOpen()) await refreshProbes(undefined, true); } finally { setChecking(false); }
      }}>{checking ? "Checking…" : "Check again"}</Button>}
    </div>
    {harnesses.filter(h => !editAcp || !h.customAgent).map(renderHarness)}
    {editAcp && <section aria-label="Custom ACP agents">
      <div className="settings-agents-heading">
        <h3 className="form-group-title">Custom ACP agents</h3>
        <Button variant="gray" disabled={!client} onClick={() => editAcp()}>Add ACP agent…</Button>
      </div>
      {harnesses.filter(h => h.customAgent).map(renderHarness)}
      {Object.entries(acpAgents ?? {}).filter(([, agent]) => !agent.enabled).map(([id, agent]) =>
        <div className="form-group" key={id}><FormRow label={agent.displayName} help="Disabled">
          <Button variant="gray" onClick={() => editAcp(id)}>Edit…</Button>
        </FormRow></div>)}
    </section>}
    {!harnesses.length && <p role="status">{loaded ? "No harnesses configured." : "Checking…"}</p>}
  </>;
}
