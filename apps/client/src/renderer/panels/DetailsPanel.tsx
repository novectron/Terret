import { CHATS_PROJECT_ID, isHarnessReady, selectedModel, type RateLimitWindow, type Usage } from "@terret/protocol";
import { SquareTerminal } from "lucide-react";
import { useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { errorText } from "../../shared/error-text.ts";
import { cliCommand, openInCli } from "../shell/cli-terminal.ts";
import { CliMaintenance } from "../shell/CliMaintenance.tsx";
import { CliSignIn } from "../shell/CliSignIn.tsx";
import { displayVersion } from "../shell/diagnostics.ts";
import { harnessName, NO_FOLDER } from "../shell/SessionBits.tsx";
import { effectiveSettings } from "../shell/use-session-goal.ts";
import { composerAdapter, effectiveEffort } from "../state/composer-adapters.ts";
import { useConnection } from "../state/connection.ts";
import { effortLabel } from "../state/effort.ts";
import { activeCatalog, useSessionView } from "../state/session-view.ts";
import { useUi } from "../state/ui.ts";
import { useCatalog, useWorkspace } from "../state/workspace.ts";
import { PrivateValue } from "../ui/Disclosure.tsx";
import { displayPath, useHomeDir } from "../ui/path-display.ts";
import { Button } from "../ui/primitives.tsx";
import { McpSection } from "./McpSection.tsx";
import { LimitMeter } from "../usage/LimitMeter.tsx";

/** The selected chat's harness, account, model and usage, and the server it runs on. */
export function DetailsPanel() {
  const home = useHomeDir();
  const { server, state } = useConnection(useShallow(s => ({ server: s.server, state: s.state })));
  const selectedSessionId = useWorkspace(s => s.selectedSessionId);
  const session = useWorkspace(s => selectedSessionId ? s.sessions[selectedSessionId] : undefined);
  const probe = useWorkspace(s => session ? s.probes[session.harness] : undefined);
  const h = useWorkspace(s => s.harnesses.find(h => h.id === session?.harness));
  const defaults = useCatalog(session?.harness ?? "", session?.cwd ?? "", false,
    h?.capabilities.dynamicConfiguration ? session?.id : undefined)?.catalog ?? null;
  const [error, setError] = useState("");
  const covered = useUi(s => s.settingsOpen || !!s.browser || !!s.teamSheet || !!s.keptWorktree);
  const view = useSessionView((s) => (s.sessionId === selectedSessionId ? s.view : null));
  const version = displayVersion(probe?.version);
  const worktree = session?.worktree ?? session?.sharedWorktree;

  const settings = effectiveSettings(view, session);
  const options = activeCatalog(view) ?? defaults;
  const model = selectedModel(options, settings?.model ?? settings?.appliedModel);
  const effort = session && settings && effectiveEffort(composerAdapter(h), {
    catalog: options, model, settings, team: !!session.teamMember, draft: false,
  });
  const interactive = () => {
    if (!session || !h) return;
    setError("");
    void openInCli({ key: `cli:${session.id}`, title: harnessName(h.id), cwd: session.cwd,
      launch: { purpose: "interactive", owner: { harness: h.id, sessionId: session.id } }, command: cliCommand(h.terminalCommands.interactive, probe?.path, h.id) }).catch(err => setError(errorText(err)));
  };

  return (
    <div className="details selectable">
      {error && <p className="details-note" role="alert">{error}</p>}
      {session && (
        <section>
          <h4>Session</h4>
          <dl className="details-list">
            <dt>Agent</dt>
            <dd>
              {harnessName(session.harness)}
              {version && " " + version}
            </dd>
            {probe?.auth.state === "signed-in" && (
              <>
                <dt>Account</dt>
                <dd>Signed in {!covered && probe.auth.account && <PrivateValue value={probe.auth.account} harness={harnessName(session.harness)} />}</dd>
              </>
            )}
            {(model || settings?.model || settings?.appliedModel) && <><dt>Model</dt>
              <dd>{model?.label ?? settings?.model ?? settings?.appliedModel}</dd></>}
            {(effort || !!model?.efforts.length) && <><dt>Effort</dt>
              <dd>{effortLabel(model, effort) ?? "Default"}</dd></>}
            <dt>Folder</dt>
            {session.projectId === CHATS_PROJECT_ID
              ? <dd title={home && displayPath(session.cwd, home)}>{NO_FOLDER}</dd>
              : <dd className="mono">{home === undefined ? "…" : displayPath(session.cwd, home)}</dd>}
            {worktree && (
              <>
                <dt>Branch</dt>
                <dd className="mono">{worktree.branch}</dd>
              </>
            )}
            {session.nativeId && (
              <>
                <dt>Session id</dt>
                <dd className="mono">{session.nativeId}</dd>
              </>
            )}
          </dl>
          <div className="details-actions">
            {!!h?.terminalCommands.interactive.length && <Button
              variant="gray"
              disabled={probe?.installed === false}
              title="Open CLI settings and commands"
              onClick={interactive}
            >
              <SquareTerminal size={14} /> Open {harnessName(session.harness)} in terminal
            </Button>}
            {probe && h && <CliMaintenance harness={h} probe={probe} cwd={session.cwd} sessionId={session.id} />}
            {probe?.installed && !probe.setup?.prerequisite?.required && (probe.auth.state === "signed-out" || probe.terminalLogin && !isHarnessReady(probe)) &&
              <CliSignIn harness={h} cwd={session.cwd} sessionId={session.id} />}
          </div>
        </section>
      )}
      {session && !session.nativeGone && h?.capabilities.extensions && (
        <McpSection
          key={session.id}
          sessionId={session.id}
          sessionStatus={view?.status}
        />
      )}
      {view?.usage && <UsageSection usage={view.usage} />}
      {session && <Button className="usage-history-button" variant="gray"
        onClick={() => useWorkspace.getState().openScreen("usage", session.id)}>Usage history</Button>}
      {view && view.rateLimits.length > 0 && <LimitsSection windows={view.rateLimits} />}
      <section>
        <h4>Server</h4>
        <dl className="details-list">
          <dt>Status</dt>
          <dd>{state === "open" ? "Connected" : state}</dd>
          {server && (
            <>
              <dt>Version</dt>
              <dd>
                {server.version} (protocol {server.protocolVersion})
              </dd>
              <dt>Data</dt>
              <dd className="mono">{home ? displayPath(server.dataDir, home) : "…"}</dd>
            </>
          )}
        </dl>
      </section>
    </div>
  );
}

function UsageSection({ usage }: { usage: Usage }) {
  return (
    <section>
      <h4>Token usage</h4>
      <dl className="details-list">
        <dt>Input</dt>
        <dd>{usage.inputTokens.toLocaleString()}</dd>
        <dt>Cached</dt>
        <dd>{usage.cachedInputTokens.toLocaleString()}</dd>
        <dt>Output</dt>
        <dd>{usage.outputTokens.toLocaleString()}</dd>
      </dl>
    </section>
  );
}

function LimitsSection({ windows }: { windows: RateLimitWindow[] }) {
  return (
    <section>
      <h4>Usage limits</h4>
      {windows.map(w => <LimitMeter key={w.label} window={w} />)}
    </section>
  );
}
