import type { SessionSummary } from "@terret/protocol";
import { useState } from "react";
import { useConnection } from "../state/connection.ts";
import { Button } from "../ui/primitives.tsx";
import { harnessName } from "./SessionBits.tsx";
import { DeleteSessionSheet } from "./DeleteSessionSheet.tsx";

/** A CLI must confirm the loss before its composer becomes a historical record. */
export function nativeGoneLabel(session?: Pick<SessionSummary, "nativeGone" | "harness">) {
  return session?.nativeGone ? `No longer in ${harnessName(session.harness)}` : null;
}

export function NativeGone({ session, label }: { session: SessionSummary; label: string }) {
  const client = useConnection(s => s.client);
  const [confirm, setConfirm] = useState(false);
  return <div className="native-gone">
    <span>{label}</span>
    <Button disabled={!client} onClick={() => setConfirm(true)}>Delete…</Button>
    {confirm && <DeleteSessionSheet key={session.id} session={session} canDeleteNative={false} onClose={() => setConfirm(false)} />}
  </div>;
}
