import { useRef, useState, type ReactNode } from "react";
import { RpcError, UpdatePreflight, type HarnessInfo, type HarnessUpdateTarget } from "@terret/protocol";
import { useConnection } from "../state/connection.ts";
import { ExternalLink } from "../ui/ExternalLink.tsx";
import { harnessPalette } from "../ui/harness-colors.ts";
import { HarnessLogo } from "../ui/HarnessLogo.tsx";
import { Button, Sheet, SheetActions } from "../ui/primitives.tsx";
import { useAction } from "../ui/use-action.ts";
import { openCliUpdate } from "./cli-terminal.ts";
import { displayVersion } from "./diagnostics.ts";

const comparison = { older: "Older than tested", equal: "Tested version", newer: "Newer than tested" };

function status(target: HarnessUpdateTarget) {
  switch (target.status) {
    case "checking": return "Checking…";
    case "error": return "Check failed";
    case "current": return "Up to date";
    case "available": return "Update available";
    case "unknown": return target.installed === false ? "Not installed" : "Unknown";
  }
}

export function HarnessUpdate({ harness, target, policy, onTerminal }: {
  harness: HarnessInfo; target: HarnessUpdateTarget; policy: ReactNode; onTerminal(): void;
}) {
  const { id, action } = target;
  const client = useConnection(s => s.client);
  const cwd = useConnection(s => s.server?.dataDir);
  const { pending, error, act } = useAction();
  const opener = useRef<HTMLButtonElement>(null);
  const [warning, setWarning] = useState<UpdatePreflight>();
  function dismiss() {
    setWarning(undefined);
    opener.current?.focus();
  }
  function launch(confirmed?: UpdatePreflight) {
    if (!client || !cwd) return;
    void act(async () => {
      const preview = confirmed ?? await client.request("updates.preflight", { target: id });
      if (!opener.current) return;
      if (!confirmed && preview.work.length) return setWarning(preview);
      try {
        await openCliUpdate(harness, preview, cwd);
        onTerminal();
      } catch (err) {
        const next = UpdatePreflight.safeParse(err instanceof RpcError ? err.data : undefined);
        if (next.success && next.data.target === id) return setWarning(next.data);
        setWarning(undefined);
        throw err;
      }
    });
  }
  return <section aria-label={harness.displayName} className="update-row">
    <div className="update-line">
      <h4 style={{ color: harnessPalette(id)?.("accent") }}><HarnessLogo harness={id} size={18} />{harness.displayName}</h4>
      <span role="status">{status(target)}</span>
      <Button disabled={!client || pending || target.status === "checking"}
        onClick={() => void act(() => client!.request("updates.check", { target: id }))}>{target.status === "error" ? "Retry" : "Check"}</Button>
      {action?.kind === "open-cli" && <Button ref={opener} variant="gray" disabled={!client || !cwd || pending}
        onClick={() => launch()}>Update in CLI</Button>}
      {action?.kind === "link" && <ExternalLink href={action.url}>Update instructions</ExternalLink>}
      {policy}
    </div>
    <div className="update-versions">
      <span>Installed <b>{target.installed === false ? "—" : displayVersion(target.current) ?? "Unknown"}</b>
        {target.comparison && <small>{comparison[target.comparison]}</small>}</span>
      <span>Last tested <b>{target.testedVersion ?? "Unknown"}</b></span>
      <span>Latest available <b>{target.latest ?? "Unknown"}</b>
        {target.latestBeyondTested && <small>Newer than tested</small>}</span>
    </div>
    {target.hint && <p>{target.hint}</p>}
    {target.restartNote && <p>{target.restartNote}</p>}
    {error && <p className="form-error" role="alert">{error}</p>}
    {warning && <Sheet title={"Update " + harness.displayName + " while work is running?"} confirm busy={pending} onClose={dismiss}>
      <p className="sheet-text">The CLI updater may interrupt this work. Terret will leave it running.</p>
      <ul className="update-work">{warning.work.map(({ sessionId, title, team }) =>
        <li key={sessionId}>{team && <strong>{team.name} · {team.displayName} — </strong>}{title || "Untitled conversation"}</li>)}</ul>
      <SheetActions><Button variant="filled" disabled={pending} onClick={() => launch(warning)}>Continue</Button></SheetActions>
    </Sheet>}
  </section>;
}
