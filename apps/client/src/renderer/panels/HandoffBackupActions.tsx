import { useAction } from "../ui/use-action.ts";
import { useState } from "react";
import type { HandoffBackup } from "@terret/protocol";
import { useConnection } from "../state/connection.ts";
import { useDisplayPath } from "../ui/path-display.ts";
import { Button, DestructiveSheet } from "../ui/primitives.tsx";
import { DeliveryProblem } from "./DeliveryProblem.tsx";

export function HandoffBackupActions({ sessionId, backup, discarded }: { sessionId: string; backup: HandoffBackup; discarded?(): void }) {
  const displayPath = useDisplayPath(true);
  const client = useConnection(s => s.client);
  const [confirm, setConfirm] = useState(false);
  const { pending: busy, act: perform } = useAction();
  const [error, setError] = useState<unknown>();

  async function discard() {
    if (!client || busy) return;
    await perform(async () => {
      setError(undefined);
      await client.request("session.handoffBackupDiscard", { sessionId, backupId: backup.id });
      discarded?.();
    }, setError);
  }

  return <div>
    {confirm && <DestructiveSheet title="Discard backup?" action="Discard backup" disabled={!client || busy}
      onClose={() => setConfirm(false)} onConfirm={discard}>
      <p className="sheet-text">This permanently deletes the saved originals.</p>
    </DestructiveSheet>}
    <Button disabled={!client || busy} onClick={() => {
      setError(undefined);
      void window.terret.revealHandoffBackup(sessionId, backup.id).catch(() => {
        setError(new Error("Could not reveal the saved originals at " + displayPath(backup.path) + "."));
      });
    }}>Reveal</Button>
    <Button disabled={!client || busy} onClick={() => setConfirm(true)}>Discard…</Button>
    {!!error && <DeliveryProblem error={error} />}
  </div>;
}
