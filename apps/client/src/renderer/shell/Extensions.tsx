import { useAction } from "../ui/use-action.ts";
import { useRequest } from "../state/use-request.ts";
import { errorText } from "../../shared/error-text.ts";
import type { ExtensionAction, ExtensionKind, ExtensionList, ExtensionRow, NativeContext, NativeScope } from "@terret/protocol";
import { ExtensionEntry } from "./ExtensionEntry.tsx";
import { PluginInspector } from "./PluginInspector.tsx";
import { useState } from "react";
import { useConnection } from "../state/connection.ts";
import { useWorkspace } from "../state/workspace.ts";
import { Button, DestructiveSheet, FormRow } from "../ui/primitives.tsx";
import { AgentDefinition } from "./AgentDefinition.tsx";
import { openConfigurationCli } from "./cli-terminal.ts";

export function Extensions({ harness, projectId, sessionId, kind, cwd, projectName, close }: NativeContext & { kind: ExtensionKind; cwd: string; projectName?: string; close(): void }) {
  const info = useWorkspace(s => s.harnesses.find(h => h.id === harness));
  const client = useConnection(s => s.client);
  const [list, setList] = useState<ExtensionList>();
  const [revision, setRevision] = useState(0);
  const [loading, setLoading] = useState(true);
  const { pending, act: perform } = useAction();
  const busy = loading || pending;
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [editor, setEditor] = useState<ExtensionRow | "new">();
  const [inspecting, setInspecting] = useState<ExtensionRow>();
  const [removingMarket, setRemovingMarket] = useState<NonNullable<ExtensionList["marketplaces"]>[number]>();
  const [install, setInstall] = useState<ExtensionRow>();
  const [filter, setFilter] = useState("");
  const [browse, setBrowse] = useState(false);
  const [limit, setLimit] = useState(40);
  useRequest([client, harness, projectId, sessionId, kind, revision], () => {
    if (!client) return;
    setLoading(true); setError("");
    return client.request("extensions.list", { harness, projectId, sessionId, kind });
  },
    result => { setList(result); setLoading(false); }, message => { setError(message); setList(undefined); setLoading(false); });
  async function change(action: ExtensionAction) {
    if (!client || busy) return;
    await perform(async () => {
      setMessage(""); setInstall(undefined);
      setMessage(await client.request("extensions.change", { harness, projectId, sessionId, action }));
      if (action.type === "pluginRemove") setInspecting(undefined);
    }, err => { setMessage(errorText(err)); });
    setRevision(n => n + 1);
  }
  async function openCli() {
    try {
      await openConfigurationCli(harness, cwd, sessionId);
      close();
    } catch (e) { setError(errorText(e)); }
  }
  if (inspecting) return <PluginInspector harness={harness} projectId={projectId} sessionId={sessionId}
    row={inspecting} busy={busy} revision={revision} change={action => void change(action)}
    message={message} onBack={() => setInspecting(undefined)} />;
  if (editor) return <AgentDefinition harness={harness} row={editor === "new" ? undefined : editor} projectId={projectId} sessionId={sessionId} close={feedback => {
    setEditor(undefined); if (feedback) { setMessage(feedback); setRevision(n => n + 1); }
  }} />;
  const available = list?.rows.some(r => r.enabled === undefined && r.install);
  const rows = (list?.rows ?? []).filter(r => (kind !== "plugins" || (browse ? r.enabled === undefined : r.enabled !== undefined)) &&
    [r.name, r.source, r.scope].some(s => s?.toLowerCase().includes(filter.toLowerCase())));
  return <>
    {kind === "agents" && (info?.capabilities.editAgentFiles || cwd) && <div className="extension-toolbar">
      {info?.capabilities.editAgentFiles ? <Button variant="gray" disabled={busy} onClick={() => setEditor("new")}>New subagent</Button>
        : <Button variant="gray" onClick={() => void openCli()}>Open in CLI</Button>}
    </div>}
    {kind === "agents" && list?.imports && <>
      {list?.imports?.map(i => <FormRow key={i.scope} label={"Importable subagents · " + i.scope} help={i.names.join(", ")}>
        <Button disabled={busy} onClick={() => void change({ type: "import", ...i })}>Import subagents</Button>
      </FormRow>)}
    </>}
    {kind === "plugins" && available && <FormRow label="Plugins"><select aria-label="Plugin list" value={browse ? "available" : "installed"}
      onChange={e => { setBrowse(e.target.value === "available"); setInstall(undefined); setLimit(40); }}>
      <option value="installed">Installed</option><option value="available">Marketplace</option>
    </select></FormRow>}
    {kind === "plugins" && list?.marketplaces?.map(market => <FormRow key={market.name + "/" + market.scope}
      label={market.name} help={market.scope}>
      {market.editable && <>
        {market.refreshable && <Button disabled={busy} onClick={() => void change({
          type: "marketUpdate", name: market.name, scope: market.scope as NativeScope | undefined, confirmed: true,
        })}>Refresh marketplace</Button>}
        <Button disabled={busy} onClick={() => setRemovingMarket(market)}>Remove…</Button>
      </>}
    </FormRow>)}
    {removingMarket && <DestructiveSheet title={"Remove marketplace " + removingMarket.name + "?"} action="Remove"
      disabled={busy} onClose={() => setRemovingMarket(undefined)} onConfirm={() => change({
        type: "marketRemove", name: removingMarket.name, scope: removingMarket.scope as NativeScope | undefined, confirmed: true,
      })} />}
    {kind === "plugins" && list && <p className="sheet-note">Add marketplaces in the native CLI.</p>}
    {!!list?.rows.length && <FormRow label="Filter"><input aria-label="Filter extensions" className="shell-field request-input" value={filter}
      onChange={e => { setFilter(e.target.value); setLimit(40); }} /></FormRow>}
    {rows.slice(0, limit).map(row => <ExtensionEntry key={row.id + "|" + row.scope} row={row} projectName={projectName} kind={kind} userPreferences={info?.capabilities.userExtensionPreferences}
      busy={busy} confirming={row === install} confirm={setInstall} change={change} edit={setEditor} inspect={setInspecting}
      open={file => void window.terret.openSettingsFile(file, { harness, projectId, sessionId }, "agents").catch(e => setError(errorText(e)))} />)}
    {rows.length > limit && <Button onClick={() => setLimit(n => n + 40)}>Show more</Button>}
    {list && !rows.length && !busy && <p className="sheet-note">No matching {kind === "agents" ? "subagents" : kind}.</p>}
    {list?.note && <p className="sheet-note">{list.note}</p>}
    {busy && <p className="sheet-note" role="status">Updating…</p>}
    {error && <p className="sheet-error" role="alert">{error}</p>}
    {message && <p className="sheet-note" role="status">{message}</p>}
    <Button disabled={busy} onClick={() => { setInstall(undefined); setRevision(n => n + 1); }}>Refresh</Button>
  </>;
}
