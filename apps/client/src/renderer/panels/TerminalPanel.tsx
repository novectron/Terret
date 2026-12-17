import { errorText } from "../../shared/error-text.ts";
import { Columns2, Plus, X } from "lucide-react";
import { useId, useRef, useState } from "react";
import { useConnection } from "../state/connection.ts";
import { addTerminalSelection, draftStore } from "../state/composer-drafts.ts";
import { addShell, firstTerminal, removeTab, selectTab, terminalScope, useTerminalLayouts } from "../state/terminal-layout.ts";
import { useWorkspace } from "../state/workspace.ts";
import { moveControlFocus } from "../ui/control-focus.ts";
import { useHarnessColors } from "../ui/harness-colors.ts";
import { IconButton } from "../ui/primitives.tsx";
import { TerminalView } from "./TerminalView.tsx";
import { ScriptLauncher } from "./ProjectScripts.tsx";

export function TerminalPanel() {
  const sessionId = useWorkspace(s => s.selectedSessionId);
  const session = useWorkspace(s => sessionId ? s.sessions[sessionId] : undefined);
  const draftHarness = draftStore(s => s.launch.harness);
  const draftProjectId = draftStore(s => s.launch.projectId);
  const colors = useHarnessColors(session?.harness ?? draftHarness);
  const project = useWorkspace(s => s.projects.find(p => p.id === (session?.projectId ?? draftProjectId)));
  const scope = terminalScope(sessionId, project?.id);
  const fallback = useConnection(s => s.server?.dataDir);
  const cwd = session?.cwd ?? project?.path ?? fallback;
  const stored = useTerminalLayouts(s => s.layouts[scope]);
  const update = useTerminalLayouts(s => s.update);
  const refreshProbes = useWorkspace(s => s.refreshProbes);
  const client = useConnection(s => s.client);
  const ids = useId();
  const tabList = useRef<HTMLDivElement>(null);
  const add = useRef<HTMLButtonElement>(null);
  const [focusShell, setFocusShell] = useState<string>();
  const [focusedTab, setFocusedTab] = useState<string>();
  const [error, setError] = useState("");
  if (!cwd || (!session && !project && !stored?.tabs.length)) return <p className="panel-empty">Start a chat or choose a folder to open a terminal.</p>;
  const layout = stored || firstTerminal(scope);
  async function close(key: string) {
    if (!client) return;
    try {
      const tab = layout.tabs.find(t => t.key === key);
      if (tab?.attachOnly && tab.terminalId) await client.request("terminal.close", { terminalId: tab.terminalId });
      else await client.request("terminal.closeTab", { key });
      const wasFocused = tabList.current?.contains(document.activeElement);
      update(scope, l => removeTab(l, key));
      if (wasFocused) requestAnimationFrame(() => {
        const next = tabList.current?.querySelector<HTMLElement>('[aria-selected="true"]') ?? add.current;
        next?.focus();
      });
      setError("");
    } catch (err) { setError(errorText(err)); }
  }
  function newShell(split: boolean) {
    const next = addShell(layout, split);
    setFocusShell(next.active ?? undefined);
    update(scope, () => next);
  }
  const split = layout.visible.length === 2;
  const tabId = (key: string) => ids + "-tab-" + key;
  const panelId = (key: string) => ids + "-panel-" + key;
  const tabStop = layout.tabs.find(t => t.key === focusedTab)?.key ?? layout.active;
  return (
    <div className="terminal-panel" {...colors}>
      <div className="terminal-toolbar">
        {project && !project.discovered && <ScriptLauncher key={scope} projectId={project.id} sessionId={session?.id} scope={scope} cwd={cwd} />}
        <IconButton ref={add} icon={Plus} label="New shell" onClick={() => newShell(false)} />
        <IconButton icon={Columns2} label={split ? "Show active pane only" : "Split terminal"} active={split}
          disabled={!layout.active} onClick={() => split ? update(scope, l => ({ ...l, visible: l.active ? [l.active] : [] })) : newShell(true)} />
        <div ref={tabList} className="terminal-tabs" role="tablist" aria-label="Shells"
          onKeyDown={e => moveControlFocus(e, '[role="tab"]')}
          onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setFocusedTab(undefined); }}>
          {layout.tabs.map(t =>
            <span className={`terminal-tab ${layout.active === t.key ? "is-active" : ""}`} key={t.key}>
              <button type="button" id={tabId(t.key)} role="tab" aria-selected={layout.active === t.key}
                aria-controls={panelId(t.key)} aria-keyshortcuts="Delete" tabIndex={tabStop === t.key ? 0 : -1}
                onFocus={() => setFocusedTab(t.key)} onKeyDown={e => {
                  if (e.key === "Delete") { e.preventDefault(); void close(t.key); }
                }}
                title={t.title} onClick={() => { setFocusShell(undefined); update(scope, l => selectTab(l, t.key)); }}>{t.title}</button>
              <IconButton small icon={X} size={11} tabIndex={-1} label={`Close ${t.title}`} onClick={() => void close(t.key)} />
            </span>)}
        </div>
      </div>
      {error && <div className="terminal-banner is-error">{error}</div>}
      <div className="terminal-panes">
        {layout.visible.map(key => {
          const tab = layout.tabs.find(t => t.key === key)!;
          const activate = () => { if (key !== layout.active) update(scope, l => selectTab(l, key)); };
          return <div key={key} id={panelId(key)} role="tabpanel" className="terminal-pane" data-active={layout.active === key || undefined}
            aria-labelledby={tabId(key)} onFocusCapture={activate} onPointerDown={activate}>
            {split && <div className="terminal-pane-title">{tab.title}</div>}
            {tab.note && <p className="terminal-banner">{tab.note}</p>}
            <TerminalView termKey={key} launchId={tab.launchId ?? key} cwd={tab.cwd ?? cwd} attachOnly={tab.attachOnly} command={tab.command} active={layout.active === key} focusOnOpen={focusShell === key} onFocused={() => setFocusShell(undefined)}
              attachId={tab.terminalId} onAttach={terminalId => update(scope, l => ({ ...l, tabs: l.tabs.map(t =>
                t.key === key && t.launchId === tab.launchId ? { ...t, terminalId } : t) }))}
              onSelection={text => addTerminalSelection(sessionId ?? "new", text)}
              onExit={tab.attachOnly || tab.command ? () => void refreshProbes() : undefined} />
          </div>;
        })}
        {layout.tabs.filter(tab => !layout.visible.includes(tab.key)).map(tab =>
          <div key={tab.key} id={panelId(tab.key)} role="tabpanel" aria-labelledby={tabId(tab.key)} hidden />)}
      </div>
    </div>
  );
}
