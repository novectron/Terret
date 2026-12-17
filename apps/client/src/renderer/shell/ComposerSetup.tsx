import type { HarnessInfo, HarnessProbe } from "@terret/protocol";
import { useConnection } from "../state/connection.ts";
import { useUi } from "../state/ui.ts";
import { useWorkspace } from "../state/workspace.ts";
import { HarnessLogo } from "../ui/HarnessLogo.tsx";
import { Button } from "../ui/primitives.tsx";
import { useAction } from "../ui/use-action.ts";
import { CliMaintenance } from "./CliMaintenance.tsx";
import { CliSignIn } from "./CliSignIn.tsx";
import { ComposerNotice } from "./ComposerNotice.tsx";

export function ComposerSetup({ harness, probe, cwd, sessionId, canSwitch, catalogError, reasonId, attempts }: {
  harness: HarnessInfo; probe?: HarnessProbe; cwd: string | null; sessionId?: string; canSwitch: boolean;
  catalogError?: string; reasonId?: string; attempts: number;
}) {
  const override = useConnection(s => s.settings?.agents[harness.id]?.executable);
  const { pending, error, act } = useAction();
  const name = harness.displayName;
  const setup = probe?.setup;
  const retry = <Button variant="gray" disabled={pending}
    onClick={() => void act(() => useWorkspace.getState().refreshProbes(harness.id, true))}>
    {pending ? "Checking…" : "Check again"}
  </Button>;
  const settings = <Button variant="gray" onClick={() => useUi.getState().setSettingsOpen(true, "Harnesses")}>Harness settings</Button>;
  const maintenance = <CliMaintenance key={setup?.prerequisite?.url} mode="composer" harness={harness} probe={probe} cwd={cwd} sessionId={sessionId} />;

  function prompt() {
    if (catalogError) return {
      title: "Couldn’t load models for " + name, detail: catalogError,
      actions: <Button variant="gray" onClick={() => useWorkspace.getState().invalidateCatalogs(harness.id)}>Retry</Button>,
    };
    if (!probe) return { title: "Couldn’t check " + name, detail: "Check again or review the CLI in Harness settings.", actions: <>{settings}{retry}</> };
    if (setup?.prerequisite?.required) return {
      title: name + " needs setup", detail: setup.prerequisite.message, actions: <>{maintenance}{retry}</>,
    };
    if (!probe.installed) {
      if (override) return {
        title: "Check the binary path for " + name, detail: probe.error || setup?.hint || "Change or clear the path in Harness settings.", actions: settings,
      };
      const manual = !setup?.command && !harness.installInstructionsUrl;
      const install = canSwitch ? "Install the CLI or choose another agent to start chatting." : "Install the CLI to continue this chat.";
      return {
        title: name + " isn’t installed",
        detail: [setup?.hint || (manual && probe.error) || install, setup?.prerequisite?.message].join(" ").trim(),
        actions: <>{maintenance}{manual ? settings : !setup?.command && retry}</>,
      };
    }
    if (probe.auth.state === "signed-out" || probe.terminalLogin && probe.auth.state === "unknown") {
      const terminal = probe.terminalLogin || harness.terminalCommands.login.length;
      return {
        title: "Sign in to " + name,
        detail: probe.auth.detail || (terminal ? "Use the terminal to sign in and continue." : "Sign in using the agent’s CLI, then check again."),
        actions: terminal ? <CliSignIn harness={harness} cwd={cwd} sessionId={sessionId} /> : retry,
      };
    }
    return { title: name + " isn’t ready", detail: probe.error || "Review the CLI in Harness settings.", actions: <>{settings}{retry}</> };
  }

  const { title, detail, actions } = prompt();
  return <ComposerNotice icon={<HarnessLogo harness={harness.id} size={22} />} reasonId={reasonId}
    title={<span key={attempts}>{attempts > 0 && "Can’t send. "}{title}</span>} detail={detail}
    actions={<>{actions}{error && <span role="alert">{error}</span>}</>} />;
}
