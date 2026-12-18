import { useAction } from "../ui/use-action.ts";
import { useHarnessInfo } from "../state/workspace.ts";
import { useRequest } from "../state/use-request.ts";
import { errorText } from "../../shared/error-text.ts";
import { useState } from "react";
import { McpChange, type HarnessInfo, type McpConfigRow, type McpInventory, type NativeContext, type NativeScope } from "@terret/protocol";
import { useConnection } from "../state/connection.ts";
import { HarnessLogo } from "../ui/HarnessLogo.tsx";
import { Plus, Pencil, Trash2, FileText } from "lucide-react";
import { Button, DestructiveSheet, FormRow, IconButton, Sheet } from "../ui/primitives.tsx";
import { McpSection } from "../panels/McpSection.tsx";
import { invalidateMcpStatus } from "../panels/mcp-status.ts";

type Draft = { name: string; scope: NativeScope | "web"; type: "stdio" | "http" | "sse"; target: string; args?: string; version?: string; layerFile?: string };

const transportLabels = { http: "HTTP", sse: "SSE", stdio: "Local command" };

export function McpSettings({ harness, sessionId, projectId, onResource, webOnly = false, manager }: NativeContext & {
  manager?: { agents: HarnessInfo[]; revision: number; refresh(): void };
  onResource?(server: string, name: string): void; webOnly?: boolean;
}) {
  const transports = useHarnessInfo(harness)?.capabilities.presentation?.mcp?.transports;
  const client = useConnection(s => s.client);
  const [config, setConfig] = useState<McpInventory>();
  const [draft, setDraft] = useState<Draft>();
  const [removing, setRemoving] = useState<McpConfigRow>();
  const [revision, setRevision] = useState(0);
  const { pending: busy, error, setError, act: perform } = useAction();
  const [extra, setExtra] = useState<Record<string, McpInventory>>({});
  const [selected, select] = useState<string[]>([]);
  const [files, choose] = useState<Record<string, string>>({});
  const [results, report] = useState<Record<string, string>>({});
  const adding = !!manager && !!draft && !draft.version && draft.scope !== "web";
  const [note, setNote] = useState("");
  useRequest([client, harness, sessionId, projectId, revision, manager?.revision], () => client ? client.request("mcp.config", { harness, projectId, sessionId }) : undefined,
    value => { setConfig(value); setError(""); }, message => { setConfig(undefined); setError(message); });

  useRequest([client, adding, projectId, manager?.revision], () => !adding || !client ? undefined :
    Promise.all((manager?.agents ?? []).filter(a => a.id !== harness).map(async a => {
      const value = await client.request("mcp.config", { harness: a.id, projectId }).catch(() => undefined);
      return [a.id, value] as const;
    })), rows => setExtra(Object.fromEntries(rows.filter(r => r[1])) as Record<string, McpInventory>));

  const destinations = manager?.agents.filter(a => a.id === harness || selected.includes(a.id)) ?? [];
  const inventory = (id: string) => id === harness ? config : extra[id];
  const choices = (id: string) => inventory(id)?.addTargets?.filter(t => t.scope === draft?.scope) ?? [];
  const compatible = (agent: HarnessInfo) => draft && draft.scope !== "web" &&
    agent.capabilities.presentation?.mcp?.transports.includes(draft.type) && inventory(agent.id)?.scopes.includes(draft.scope);

  async function apply(input: unknown) {
    if (!client || busy) return;
    setError("");
    const parsed = McpChange.safeParse(input);
    if (!parsed.success) { setError(parsed.error.issues[0]?.message ?? "Check the server configuration."); return; }
    await perform(async () => {
      const change = parsed.data;
      if (adding && change.action === "save" && manager) {
        const pending = destinations.filter(a => results[a.id] !== "Added");
        if (!pending.length || pending.some(a => !compatible(a) || choices(a.id).length && !choices(a.id).some(t => t.file === files[a.id])))
          throw new Error("Choose compatible destinations and configuration files.");
        const outcomes = await Promise.allSettled(pending.map(a =>
          client.request("mcp.change", { harness: a.id, projectId, change: { ...change, layerFile: files[a.id] } })));
        const next = { ...results };
        outcomes.forEach((result, i) => {
          next[pending[i]!.id] = result.status === "fulfilled" ? "Added" : "Could not add. Refresh and check the destination.";
        });
        report(next);
        if (outcomes.every(r => r.status === "fulfilled")) setDraft(undefined);
        manager.refresh();
        return;
      }
      const result = await client.request("mcp.change", { harness, sessionId, projectId, change: parsed.data });
      setNote(result.message);
      setDraft(undefined);
      setRevision(value => value + 1);
      if (sessionId) invalidateMcpStatus(client, sessionId);
      if (result.url) await window.terret.openExternal(result.url);
    });
  }

  function save(value: Draft) {
    if (value.scope === "web") return apply({ action: "web", name: value.name, url: value.target });
    return apply({ action: "save", name: value.name, scope: value.scope, version: value.version, layerFile: value.layerFile,
      transport: value.type === "stdio" ? { type: "stdio", command: value.target || undefined,
        args: value.args === undefined ? undefined : value.args ? value.args.split(/\r?\n/) : [] }
        : { type: value.type, url: value.target || undefined },
    });
  }

  function edit(row?: McpConfigRow, web = false) {
    if (row && (!row.version || !row.editable || !["stdio", "sse", "http"].includes(row.transport))) return;
    setError("");
    report({}); select([]); choose({}); setExtra({});
    setDraft({ name: row?.name ?? "", scope: web ? "web" : (row?.scope as NativeScope | undefined) ?? config?.scopes[0] ?? "user",
      version: row?.version, layerFile: row?.layerFile, type: web ? "http" : (row?.transport as Draft["type"] | undefined) ?? "http", target: "",
    });
  }

  function openFile(row: McpConfigRow) {
    if (row.file) void window.terret.openSettingsFile(row.file, { harness, sessionId, projectId }, "mcp").catch(e => setError(errorText(e)));
  }

  const agent = manager?.agents.find(a => a.id === harness);
  const feedback = <>
    {manager?.agents.map(a => results[a.id] && <p key={a.id} className="sheet-note agent-heading" role="status"><HarnessLogo harness={a.id} />{a.displayName} · {results[a.id]}</p>)}
    {note && <p className="sheet-note" role="status">{note}</p>}
    {error && <p className="sheet-error" role="alert">{error}</p>}
    {!config && !error && <p className="sheet-note" role="status">Loading MCP configuration…</p>}
  </>;
  const partial = Object.values(results).includes("Added");
  const editor = draft && <form className={manager ? "mcp-editor" : "form-group"} onSubmit={e => { e.preventDefault(); void save(draft); }}>
    <fieldset className={manager ? "form-group" : undefined} disabled={partial}
      style={{ margin: 0, padding: 0, minWidth: 0, border: manager ? undefined : 0 }}>
      <FormRow label="Name"><input className="shell-field request-input" aria-label="Server name" autoFocus value={draft.name} disabled={busy || !!draft.version}
        placeholder="my-server" onChange={e => setDraft({ ...draft, name: e.target.value })} /></FormRow>
      {draft.scope !== "web" && <>
        <FormRow label="Scope"><select aria-label="Scope" disabled={busy || !!draft.version} value={draft.scope}
          onChange={e => { choose({}); setDraft({ ...draft, scope: e.target.value as NativeScope, layerFile: undefined }); }}>{config?.scopes.map(scope => <option key={scope} value={scope}>{scope[0]!.toUpperCase() + scope.slice(1)}</option>)}</select></FormRow>
        <FormRow label="Transport"><select aria-label="Transport" disabled={busy || !!draft.version} value={draft.type}
          onChange={e => setDraft({ ...draft, type: e.target.value as Draft["type"], target: "" })}>
          {transports?.map(type => <option key={type} value={type}>{transportLabels[type]}</option>)}
        </select></FormRow>
      </>}
      <FormRow label={draft.type === "stdio" ? "Executable" : "Endpoint"} stacked
        help={draft.version ? draft.type === "stdio"
          ? "A different executable clears saved arguments and environment credentials. Enter any arguments it needs below."
          : "A new endpoint clears the server’s saved HTTP credentials." : undefined}>
        <input className="shell-field request-input" aria-label={draft.type === "stdio" ? "Executable" : "Endpoint"} value={draft.target}
          disabled={busy} placeholder={draft.version ? "Keep current value" : draft.type === "stdio" ? "Path to executable" : "https://example.com/mcp"}
          onChange={e => setDraft({ ...draft, target: e.target.value })} />
      </FormRow>
      {draft.type === "stdio" && <FormRow label="Arguments" help="One argument per line" stacked>
        <textarea className="shell-field request-input" aria-label="Arguments" rows={3} disabled={busy} value={draft.args ?? ""}
          placeholder={draft.version && !draft.target.trim() && draft.args === undefined ? "Keep current arguments" : undefined}
          onChange={e => setDraft({ ...draft, args: e.target.value })} />
        {draft.version && <Button disabled={busy} onClick={() => setDraft({ ...draft, args: "" })}>Clear arguments</Button>}
      </FormRow>}
    </fieldset>
    {adding && <FormRow stacked label="Add to" help="Each agent keeps its own entry.">
      {manager.agents.map(a => {
        const checked = a.id === harness || selected.includes(a.id);
        const done = results[a.id] === "Added";
        return <div className="mcp-destination" key={a.id}>
          <label className="sheet-checkbox"><input type="checkbox" checked={checked} disabled={busy || done || a.id === harness || !checked && !compatible(a)}
            onChange={() => select(checked ? selected.filter(id => id !== a.id) : [...selected, a.id])} />
            <HarnessLogo harness={a.id} size={16} />{a.displayName}
          </label>
          {checked && inventory(a.id)?.rows.some(r => r.name === draft.name && r.scope === draft.scope) && !done &&
            <span className="sheet-note"> Already configured. Use Edit to change this entry.</span>}
          {checked && !!choices(a.id).length && <select aria-label={"Configuration file for " + a.displayName} disabled={busy || done}
            value={files[a.id] ?? ""} onChange={e => choose({ ...files, [a.id]: e.target.value })}>
            <option value="">Choose file…</option>
            {choices(a.id).map(t => <option key={t.file}>{t.file}</option>)}
          </select>}
        </div>;
      })}
    </FormRow>}
    {!manager && !draft.version && !!choices(harness).length && <FormRow label="File">
      <select required value={draft.layerFile ?? ""} onChange={e => setDraft({ ...draft, layerFile: e.target.value })}>
        <option value="">Choose file…</option>{choices(harness).map(t => <option key={t.file}>{t.file}</option>)}
      </select></FormRow>}
    {manager && feedback}
    <div className="sheet-actions"><Button variant={manager ? "gray" : "plain"} disabled={busy} onClick={() => setDraft(undefined)}>Cancel</Button>
      <Button variant="filled" type="submit" disabled={busy || !draft.name || !draft.target.trim() && (!draft.version || draft.type !== "stdio" || draft.args === undefined)}>{draft.scope === "web" ? "Connect" : partial ? "Retry failed" : "Save"}</Button></div>
  </form>;
  if (!manager && editor) return <>{feedback}{editor}</>;
  return <>
    {agent && <FormRow label={<span className="agent-heading"><HarnessLogo harness={agent.id} size={18} />{agent.displayName}</span>}
      help={config && !config.rows.length ? "No servers" : undefined}>
      {!!config?.scopes.length && <Button aria-label={"Add server for " + agent.displayName} onClick={() => edit()}>
        <Plus size={14} /> Add server
      </Button>}
    </FormRow>}
    {editor && <Sheet title={draft?.version ? "Edit server in " + agent?.displayName : "Add MCP server"}
      confirm busy={busy} onClose={() => setDraft(undefined)}>{editor}</Sheet>}
    {!editor && feedback}
    {config && <>
      {removing && <DestructiveSheet title={"Remove " + removing.name + " from " + removing.scope + " configuration?"}
        action="Remove" disabled={busy} onClose={() => setRemoving(undefined)}
        onConfirm={() => apply({ action: "remove", name: removing.name,
          scope: removing.scope, version: removing.version, layerFile: removing.layerFile, confirmed: true })} />}
      {!webOnly && config.rows.map(row => <FormRow key={row.name + "/" + (row.layerFile ?? row.scope)} label={row.name}
        help={[row.scope, row.layerFile, row.transport.toUpperCase(), row.endpoint, row.credentialsSet && "Credentials set", !row.editable && "Read-only"].filter(Boolean).join(" · ")}>
        {manager ? <div className="mcp-entry-actions">
          {row.editable && row.version && <>
            <IconButton icon={Pencil} size={14} label={"Edit " + row.name} onClick={() => edit(row)} />
            <IconButton icon={Trash2} size={14} disabled={busy} label={"Remove " + row.name} onClick={() => setRemoving(row)} />
          </>}
          {row.file && <IconButton icon={FileText} size={14} label={"Open configuration file for " + row.name}
            onClick={() => openFile(row)} />}
        </div> : <>
          {row.editable && row.version && <><Button aria-label={`Edit ${row.name}, ${row.scope} scope${row.layerFile ? ", " + row.layerFile : ""}`} onClick={() => edit(row)}>Edit…</Button>
            <Button disabled={busy} aria-label={`Remove ${row.name}, ${row.scope} scope${row.layerFile ? ", " + row.layerFile : ""}`} onClick={() => setRemoving(row)}>Remove…</Button></>}
          {row.file && <Button onClick={() => openFile(row)} aria-label={`Open configuration file for ${row.name}, ${row.scope} scope`}>Open file</Button>}
        </>}
      </FormRow>)}
      {!manager && <div className="sheet-actions">
        {config.web && <Button onClick={() => edit(undefined, true)}>Add web connector…</Button>}
        {!webOnly && !!config.scopes.length && <Button variant="filled" onClick={() => edit()}>Add server…</Button>}
      </div>}
      {sessionId && <McpSection sessionId={sessionId} harness={harness}
        onResource={onResource} webOnly={webOnly} />}
    </>}
  </>;
}
