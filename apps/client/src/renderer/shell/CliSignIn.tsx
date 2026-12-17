import { errorText } from "../../shared/error-text.ts";
import type { CliSettings, HarnessInfo, HarnessProbe } from "@terret/protocol";
import { LogIn } from "lucide-react";
import { useState } from "react";
import { cliReadiness } from "../state/cli-readiness.ts";
import { useWorkspace } from "../state/workspace.ts";
import { useConnection } from "../state/connection.ts";
import { Button } from "../ui/primitives.tsx";
import { openSignIn } from "./cli-terminal.ts";

export function CliSignIn({ harness, cwd, cli, beforeOpen, onOpened, sessionId, signedIn, compactLabel = false }: {
  onOpened?(): void;
  /** Signed in already: the same CLI login then switches accounts. */
  signedIn?: boolean;
  compactLabel?: boolean;
  harness?: HarnessInfo; cwd?: string | null; cli?: CliSettings; beforeOpen?(): Promise<HarnessProbe | undefined>; sessionId?: string;
}) {
  const fallback = useConnection(s => s.server?.dataDir);
  const directory = cwd ?? fallback;
  const [error, setError] = useState("");
  const [opening, setOpening] = useState(false);
  const probe = useWorkspace(s => harness && s.probes[harness.id]);
  if (!harness) return null;
  if (!cliReadiness(harness, probe).terminalLogin)
    return signedIn ? null : <span>Sign in using the agent’s CLI, then check again.</span>;
  if (!directory) return null;
  return <>
    <Button variant="gray" disabled={opening} onClick={async () => {
      setError("");
      setOpening(true);
      try {
        const checked = await beforeOpen?.();
        if (beforeOpen) {
          const current = cliReadiness(harness, checked);
          if (!current.terminalLogin || !(signedIn ? current.switchAccount : current.needsLogin)) return;
        }
        await openSignIn(harness, directory, beforeOpen ? undefined : cli, checked?.path, sessionId);
        onOpened?.();
      } catch (err) { setError(errorText(err)); }
      finally { setOpening(false); }
    }}><LogIn size={13} /> {opening ? "Finish in the CLI" : signedIn ? compactLabel ? "Switch…" : "Switch account" : "Sign in"}</Button>
    {error && <span role="alert">{error}</span>}
  </>;
}
