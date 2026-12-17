import type { Settings, SettingsPatch, UpdatePolicy } from "@terret/protocol";
import { useConnection } from "../state/connection.ts";
import { useWorkspace } from "../state/workspace.ts";
import { effectiveCapabilities } from "../state/effective-capabilities.ts";
import { HarnessUpdate } from "./HarnessUpdate.tsx";
import { useAction } from "../ui/use-action.ts";
import { useEffect, useState } from "react";
import type { UpdateState, UpdateWork } from "../../shared/updates.ts";
import { Button, DestructiveSheet, Switch } from "../ui/primitives.tsx";

export function useUpdateState() {
  const [state, setState] = useState<UpdateState>();
  useEffect(() => {
    const updates = window.terret.updates;
    let current = true;
    const unsubscribe = updates.onStateChanged(next => { current = false; setState(next); });
    void updates.getState().then(next => { if (current) setState(next); }).catch(() => {});
    return () => { current = false; unsubscribe(); };
  }, []);
  return state;
}

function workSummary({ turns, teams, terminals }: UpdateWork) {
  const count = (n: number, label: string) => n ? n + " " + label + (n === 1 ? "" : "s") : "";
  const items = [count(turns, "agent turn"), count(teams, "team"), count(terminals, "terminal")].filter(Boolean);
  return "Installing now will stop " + new Intl.ListFormat("en").format(items) + ".";
}

function status(state: UpdateState) {
  switch (state.phase) {
    case "checking": return "Checking for updates…";
    case "upToDate": return "Terret is up to date.";
    case "available": return "Terret " + state.available + " is available.";
    case "downloading": return "Downloading Terret " + state.available + " · " + state.progress + "%";
    case "downloaded": return state.canInstall ? "Terret " + state.downloaded + " is ready to install." : "Test download verified.";
    case "preparingInstall": return "Preparing to restart…";
    case "installing": return "Restarting Terret…";
    case "disabled": return "Updates are unavailable for this build.";
    case "error": return "Check failed";
    default: return "Not checked yet";
  }
}

type Props = {
  policies: Settings["updates"];
  save(patch: SettingsPatch): Promise<boolean>;
  beforeInstall(): Promise<boolean>;
  onTerminal(): void;
};

export function UpdateSettings({ policies, save, beforeInstall, onTerminal }: Props) {
  const state = useUpdateState();
  const client = useConnection(s => s.client);
  const harnesses = useWorkspace(s => s.harnesses);
  const targets = useConnection(s => s.updates);
  const { pending, error, act } = useAction();
  useEffect(() => {
    if (client) void act(() => client.request("updates.list", { inspect: true }));
  }, [client]);
  function policy(name: string, value: UpdatePolicy, id?: string) {
    return <label className="update-policy">{value === "notify" ? "Notify" : "Off"}
      <Switch aria-label={"Automatic checks for " + name} checked={value === "notify"} disabled={!client}
        onChange={event => {
          const next = event.target.checked ? "notify" : "off";
          void save({ updates: id ? { harnesses: { [id]: next } } : { app: next } });
        }} />
    </label>;
  }
  return <>
    <div className="update-heading">
      <div><h3 className="form-group-title">Automatic checks</h3>
        <p>Enable notifications to check every six hours. Manual checks are always available.</p></div>
      <Button variant="gray" disabled={pending} onClick={() => void act(() => Promise.all([
        window.terret.updates.check(), client?.request("updates.check"),
      ]))}>Check all</Button>
    </div>
    {error && <p className="form-error" role="alert">{error}</p>}
    {state && <AppUpdate state={state} beforeInstall={beforeInstall}
      policy={state.phase !== "disabled" && policy("Terret", policies.app)} />}
    <div className="update-heading">
      <div><h3 className="form-group-title">Agent CLIs</h3>
        {targets.some(t => t.action?.kind === "open-cli") && <p>Update in CLI starts the updater in Terret’s terminal.</p>}</div>
    </div>
    <div className="form-group">
      {harnesses.filter(h => effectiveCapabilities(h).updates).map(h => {
        const target = targets.find(t => t.id === h.id);
        return target && <HarnessUpdate key={h.id} harness={h} target={target} onTerminal={onTerminal}
          policy={policy(h.displayName, policies.harnesses[h.id] ?? "notify", h.id)} />;
      })}
    </div>
  </>;
}

function AppUpdate({ state, beforeInstall, policy }: {
  state: UpdateState; beforeInstall: Props["beforeInstall"]; policy: React.ReactNode;
}) {
  const [later, setLater] = useState(false);
  const { pending: busy, error, act } = useAction();
  const updates = window.terret.updates;

  const install = (stopWork: boolean) => act(async () => {
    if (await beforeInstall()) {
      if (!stopWork) setLater(false);
      await updates.install(stopWork);
    }
  });
  const checking = ["checking", "downloading", "preparingInstall", "installing"].includes(state.phase);
  const confirm = !later && state.work;
  return <section className="form-group update-row" aria-label="Terret">
    <div className="update-line">
      <h3>Terret {state.current}</h3>
      {state.phase !== "disabled" && <Button variant="gray" disabled={busy || checking}
        onClick={() => void act(updates.check)}>{state.phase === "error" ? "Retry" : "Check for updates"}</Button>}
      {policy}
    </div>
    <div className="update-line">
      <div role="status">
        {status(state)}
        {state.downloaded && state.available && state.downloaded !== state.available &&
          <p>Latest available {state.available}</p>}
        {state.checkedAt && <p>Last checked {new Date(state.checkedAt).toLocaleString()}</p>}
      </div>
      {state.phase === "available" && <Button variant="filled" disabled={busy}
        onClick={() => void act(updates.download)}>Download update</Button>}
      {state.phase === "downloading" && <Button variant="gray"
        onClick={() => void updates.cancelDownload()}>Cancel</Button>}
      {state.phase === "downloaded" && state.canInstall && <Button variant="filled" disabled={busy}
        onClick={() => void install(false)}>Restart and install</Button>}
    </div>
    {confirm && <DestructiveSheet title="Stop work and install?" action="Stop work and install" disabled={busy}
      onClose={() => setLater(true)} onConfirm={() => install(true)}>
      <p className="sheet-text">{workSummary(confirm)}</p>
    </DestructiveSheet>}
    {(error || state.error) && <p className="form-error" role="alert">{error || state.error}</p>}
    {state.releases && (state.error || state.available || state.downloaded) &&
      <Button onClick={() => void act(() => window.terret.openExternal(state.releases!))}>View release notes</Button>}
  </section>;
}
