import { useAction } from "../ui/use-action.ts";
import { APP_VERSION } from "@terret/protocol";
import { useRef, useState } from "react";
import type { BackupChoice } from "../../shared/bridge.ts";
import { connect } from "../state/connection.ts";
import { useAppearance } from "../state/appearance.ts";
import { Button } from "../ui/primitives.tsx";
import { useHomeDir } from "../ui/path-display.ts";
import { Diagnostics } from "./Diagnostics.tsx";

function message(error: string, home?: string): string {
  if (!home) return "See the logs for details.";
  const pattern = home.split(/[\\/]/).map(part => part.replace(/[.*+?^${}()|[\]\\]/g, c => "\\" + c)).join("[\\\\/]");
  return error.replace(new RegExp(pattern + "(?=[\\\\/\\s'\"]|$)", "gi"), "~")
    .replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "");
}

export function RestoreBackup({ manage = false }: { manage?: boolean }) {
  const home = useHomeDir();
  const toggle = useRef<HTMLButtonElement>(null);
  const [choices, setChoices] = useState<BackupChoice[]>();
  const { pending: busy, error, act: run } = useAction();

  async function remove(name: string) {
    if (!await window.terret.deleteBackup(name)) return;
    setChoices(await window.terret.listBackups());
    requestAnimationFrame(() => toggle.current?.focus());
  }

  return <div className="backup-action">
    <div className="diagnostic-actions">
      <Button ref={toggle} variant="gray" disabled={busy} aria-expanded={!!choices} onClick={() => {
        if (choices) setChoices(undefined);
        else void run(async () => setChoices(await window.terret.listBackups()));
      }}>{choices ? "Close backup list" : busy ? "Checking backups…" : manage ? "Manage backups…" : "Restore backup…"}</Button>
      <Button variant="gray" disabled={busy} onClick={() => void run(() => window.terret.openBackupsFolder())}>Open backups folder</Button>
    </div>
    {choices && (choices.length ? <ul className="backup-list" aria-label="Backups, newest first">
      {choices.map(b => {
        const title = "Terret " + b.version + " · " + new Date(b.time).toLocaleString();
        return <li key={b.name}>
          <div className="backup-detail">
            <strong>{title}</strong>
            <p>Schema {b.schema}{b.version === APP_VERSION && " · This version"}{b.protected && " · Needed for recovery"}</p>
            {b.problem && <p>{message(b.problem, home)}</p>}
          </div>
          <div className="diagnostic-actions">
            <Button variant="gray" disabled={busy || !!b.problem} aria-label={"Restore " + title}
              onClick={() => void run(() => window.terret.restoreBackup(b.name))}>Restore</Button>
            {manage && <Button variant="destructive" disabled={busy || b.protected} aria-label={"Delete backup for " + title}
              onClick={() => void run(() => remove(b.name))}>Delete backup</Button>}
          </div>
        </li>;
      })}
    </ul> : <p role="status">No completed backups yet.</p>)}
    <p>Terret keeps the three newest backups and any needed for recovery. Backups include conversations, team data and attachments, even if you later delete them.</p>
    {error && <p role="alert" className="sheet-error">{message(error, home)}</p>}
  </div>;
}

export function StartupFailure({ error }: { error: string }) {
  useAppearance(undefined);
  const home = useHomeDir();
  return <main className="startup-failure">
    <div className="startup-caption" aria-hidden="true" />
    <section aria-labelledby="startup-heading">
      <h1 id="startup-heading">Terret {APP_VERSION} couldn’t start</h1>
      <p className="selectable" role="alert">{message(error, home)}</p>
      <RestoreBackup />
      <Button variant="gray" onClick={() => void connect()}>Try again</Button>
      <Diagnostics offline />
    </section>
  </main>;
}
