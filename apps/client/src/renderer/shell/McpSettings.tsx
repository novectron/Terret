import { useAction } from "../ui/use-action.ts";
import { useHarnessInfo } from "../state/workspace.ts";
import { useRequest } from "../state/use-request.ts";
import { errorText } from "../../shared/error-text.ts";
import { useState } from "react";
import { McpChange, type McpConfigRow, type McpInventory, type NativeContext, type NativeScope } from "@terret/protocol";
import { useConnection } from "../state/connection.ts";
import { Button, DestructiveSheet, FormRow } from "../ui/primitives.tsx";
import { McpSection } from "../panels/McpSection.tsx";
import { invalidateMcpStatus } from "../panels/mcp-status.ts";

type Draft = { name: string; scope: NativeScope | "web"; type: "stdio" | "http" | "sse"; target: string; args?: string; version?: string; layerFile?: string };

const transportLabels = { http: "HTTP", sse: "SSE", stdio: "Local command" };

export function McpSettings({ harness, sessionId, projectId, onResource, webOnly = false }: NativeContext & {
  onResource?(server: string, name: string): void; webOnly?: boolean;
}) {
  const transports = useHarnessInfo(harness)?.capabilities.presentation?.mcp?.transports;
  const client = useConnection(s => s.client);
  const [config, setConfig] = useState<McpInventory>();
  const [draft, setDraft] = useState<Draft>();
  const [removing, setRemoving] = useState<McpConfigRow>();
  const [revision, setRevision] = useState(0);
  const { pending: busy, error, setError, act: perform } = useAction();
  const [note, setNote] = useState("");
  useRequest([client, harness, sessionId, projectId, revision], () => client ? client.request("mcp.config", { harness, projectId, sessionId }) : undefined,
    setConfig, setError);

  async function apply(input: unknown) {
    if (!client || busy) return;
    setError("");
    const parsed = McpChange.safeParse(input);
    if (!parsed.success) { setError(parsed.error.issues[0]?.message ?? "Check the server configuration."); return; }
    await perform(async () => {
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
    setDraft({ name: row?.name ?? "", scope: web ? "web" : (row?.scope as NativeScope | undefined) ?? config?.scopes[0] ?? "user",
      version: row?.version, layerFile: row?.layerFile, type: web ? "http" : (row?.transport as Draft["type"] | undefined) ?? "http", target: "",
    });
  }

  return <>
    {note && <p className="sheet-note" role="status">{note}</p>}
    {error && <p className="sheet-error" role="alert">{error}</p>}
    {!config && !error && <p className="sheet-note" role="status">Loading MCP configuration…</p>}
    {draft ? <form className="form-group" onSubmit={e => { e.preventDefault(); void save(draft); }}>
      <FormRow label="Name"><input className="shell-field request-input" aria-label="Server name" autoFocus value={draft.name} disabled={busy || !!draft.version}
        placeholder="my-server" onChange={e => setDraft({ ...draft, name: e.target.value })} /></FormRow>
      {draft.scope !== "web" && <>
        <FormRow label="Scope"><select aria-label="Scope" disabled={busy || !!draft.version} value={draft.scope}
          onChange={e => setDraft({ ...draft, scope: e.target.value as NativeScope })}>{config?.scopes.map(scope => <option key={scope}>{scope}</option>)}</select></FormRow>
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
      <div className="sheet-actions"><Button disabled={busy} onClick={() => setDraft(undefined)}>Cancel</Button>
        <Button variant="filled" type="submit" disabled={busy || !draft.name || !draft.target.trim() && (!draft.version || draft.type !== "stdio" || draft.args === undefined)}>{draft.scope === "web" ? "Connect" : "Save"}</Button></div>
    </form> : config && <>
      {removing && <DestructiveSheet title={"Remove " + removing.name + " from " + removing.scope + " configuration?"}
        action="Remove" disabled={busy} onClose={() => setRemoving(undefined)}
        onConfirm={() => apply({ action: "remove", name: removing.name,
          scope: removing.scope, version: removing.version, layerFile: removing.layerFile, confirmed: true })} />}
      {!webOnly && config.rows.map(row => <FormRow key={row.name + "/" + (row.layerFile ?? row.scope)} label={row.name}
        help={[row.scope, row.layerFile, row.transport, row.endpoint, row.credentialsSet && "Credentials set", row.file && "Read-only"].filter(Boolean).join(" · ")}>
        {row.editable && <><Button aria-label={`Edit ${row.name}, ${row.scope} scope${row.layerFile ? ", " + row.layerFile : ""}`} onClick={() => edit(row)}>Edit…</Button>
          <Button disabled={busy} aria-label={`Remove ${row.name}, ${row.scope} scope${row.layerFile ? ", " + row.layerFile : ""}`} onClick={() => setRemoving(row)}>Remove…</Button></>}
        {row.file && <Button onClick={() => {
          if (row.file) void window.terret.openSettingsFile(row.file, { harness, sessionId, projectId }).catch(e => setError(errorText(e)));
        }} aria-label={`Open configuration file for ${row.name}, ${row.scope} scope`}>Open file</Button>}
      </FormRow>)}
      <div className="sheet-actions">
        {config.web && <Button onClick={() => edit(undefined, true)}>Add web connector…</Button>}
        {!webOnly && !!config.scopes.length && <Button variant="filled" onClick={() => edit()}>Add server…</Button>}
      </div>
      {sessionId && <McpSection sessionId={sessionId} harness={harness}
        onResource={onResource} webOnly={webOnly} />}
    </>}
  </>;
}
