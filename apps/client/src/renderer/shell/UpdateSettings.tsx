import { useAction } from "../ui/use-action.ts";
import { useEffect, useState } from "react";
import type { UpdateState, UpdateWork } from "../../shared/updates.ts";
import { Button, DestructiveSheet, FormRow } from "../ui/primitives.tsx";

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
    default: return "Terret checks for updates every six hours.";
  }
}

export function UpdateSettings({ beforeInstall }: { beforeInstall(): Promise<boolean> }) {
  const state = useUpdateState();
  const [later, setLater] = useState(false);
  const { pending: busy, error, act } = useAction();
  if (!state) return null;
  const updates = window.terret.updates;

  const install = (stopWork: boolean) => act(async () => {
    if (await beforeInstall()) {
      if (!stopWork) setLater(false);
      await updates.install(stopWork);
    }
  });
  const checking = ["checking", "downloading", "preparingInstall", "installing"].includes(state.phase);
  const confirm = !later && state.work;
  return <>
    <h3 className="form-group-title">Updates</h3>
    <div className="form-group">
      <FormRow label={"Terret " + state.current} help={state.checkedAt
        ? "Last checked " + new Date(state.checkedAt).toLocaleString() : undefined}>
        {state.phase !== "disabled" && <Button variant="gray" disabled={busy || checking}
          onClick={() => void act(updates.check)}>{state.phase === "error" ? "Retry" : "Check for updates"}</Button>}
      </FormRow>
      <div aria-live="polite">
        <FormRow label={status(state)} help={state.phase === "downloaded" && state.canInstall && !confirm
          ? "Terret will restart to finish updating." : undefined}>
          {state.phase === "available" && <Button variant="filled" disabled={busy}
            onClick={() => void act(updates.download)}>Download update</Button>}
          {state.phase === "downloading" && <Button variant="gray"
            onClick={() => void updates.cancelDownload()}>Cancel</Button>}
          {state.phase === "downloaded" && state.canInstall && <Button variant="filled" disabled={busy}
            onClick={() => void install(false)}>Restart and install</Button>}
        </FormRow>
        {confirm && <DestructiveSheet title="Stop work and install?" action="Stop work and install" disabled={busy}
          onClose={() => setLater(true)} onConfirm={() => install(true)}>
          <p className="sheet-text">{workSummary(confirm)}</p>
        </DestructiveSheet>}
        {(error || state.error) && <p className="form-error" role="alert">{error || state.error}</p>}
      </div>
      {state.releases && (state.error || state.available || state.downloaded) &&
        <Button onClick={() => void act(() => window.terret.openExternal(state.releases!))}>View release notes</Button>}
    </div>
  </>;
}
