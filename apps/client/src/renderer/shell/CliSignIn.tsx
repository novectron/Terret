import { errorText } from "../../shared/error-text.ts";
import type { CliSettings, HarnessInfo, HarnessProbe } from "@terret/protocol";
import { LogIn } from "lucide-react";
import { useState } from "react";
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
  const terminalLogin = useWorkspace(s => harness && s.probes[harness.id]?.terminalLogin);
  if (!harness) return null;
  if (!terminalLogin && !harness.terminalCommands.login.length)
    return signedIn ? null : <span>Sign in using the agent’s CLI, then check again.</span>;
  if (!directory) return null;
  return <>
    <Button variant="gray" disabled={opening} onClick={async () => {
      setError("");
      setOpening(true);
      try {
        const checked = await beforeOpen?.();
        if (beforeOpen && (!checked?.installed || checked.setup?.prerequisite?.required)) return;
        await openSignIn(harness, directory, beforeOpen ? undefined : cli, checked?.path, sessionId);
        onOpened?.();
      } catch (err) { setError(errorText(err)); }
      finally { setOpening(false); }
    }}><LogIn size={13} /> {opening ? "Finish in the CLI" : signedIn ? compactLabel ? "Switch…" : "Switch account" : "Sign in"}</Button>
    {error && <span role="alert">{error}</span>}
  </>;
}
