import { useAction } from "../ui/use-action.ts";
import { APP_VERSION } from "@terret/protocol";
import { useState } from "react";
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

export function RestoreBackup() {
  const home = useHomeDir();
  const [choices, setChoices] = useState<BackupChoice[]>();
  const { pending: busy, error, act: run } = useAction();

  return <div className="backup-action">
    <div className="diagnostic-actions">
      <Button variant="gray" disabled={busy} aria-expanded={!!choices} onClick={() => {
        if (choices) setChoices(undefined);
        else void run(async () => setChoices(await window.terret.listBackups()));
      }}>{choices ? "Close backup list" : "Restore backup…"}</Button>
      <Button variant="gray" disabled={busy} onClick={() => void run(() => window.terret.openBackupsFolder())}>Open backups folder</Button>
    </div>
    {choices && (choices.length ? <ul className="backup-list" aria-label="Backups, newest first">
      {choices.map(b => <li key={b.name}><Button variant="gray" disabled={busy || !b.supportedSchema}
        onClick={() => void run(() => window.terret.restoreBackup(b.name))}>
        Terret {b.version} · Schema {b.schema} · {new Date(b.time).toLocaleString()}
        {!b.supportedSchema ? " · Unsupported schema" : b.version === APP_VERSION ? " · This version" : ""}
      </Button></li>)}
    </ul> : <p role="status">No completed backups yet.</p>)}
    <p>Backups include the store, team databases and attachments. They can retain conversations you later delete.
      Worktree files, Git checkpoint refs and each CLI’s home folder stay in place.</p>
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
