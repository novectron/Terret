import { useHarnessInfo, useWorkspace } from "../state/workspace.ts";
import type { McpDetails, McpServer, SessionStatus } from "@terret/protocol";
import { ChevronRight, RefreshCw } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { useConnection } from "../state/connection.ts";
import { Button, IconButton } from "../ui/primitives.tsx";
import { useRequest } from "../state/use-request.ts";
import { useMcpStatus } from "./mcp-status.ts";

const LABEL: Record<McpServer["status"], string> = {
  connected: "Connected", pending: "Starting", "needs-auth": "Needs sign-in",
  failed: "Failed", disabled: "Disabled", unknown: "Unknown",
};
const DOT: Record<McpServer["status"], string> = { connected: "ok", pending: "info", "needs-auth": "attention", failed: "error", disabled: "", unknown: "" };

function McpRow({ server, status, onClick }: { server: McpServer; status: Status; onClick(): void }) {
  const { active, failed } = serverActivity(server, status);
  const label = active === "login" ? "Finish sign-in in the CLI" : active === "reconnect" ? "Reconnecting…"
    : failed ? "Failed" : LABEL[server.status];
  return <Button className="mcp-row" data-mcp-name={server.name} onClick={onClick}>
    <span className="status-dot" data-state={active ? "info" : failed ? "error" : DOT[server.status]} />
    <span className="mcp-summary">
      <span className="mcp-name" title={server.name}>{server.name}</span>
      <span className="mcp-status">{label}{server.scope && " · " + server.scope}
        {server.tools != null && ` · ${server.tools} ${server.tools === 1 ? "tool" : "tools"}`}
        {server.pendingRestart && ` · turns ${server.enabled ? "on" : "off"} on restart`}</span>
    </span>
    <ChevronRight size={12} aria-hidden="true" />
  </Button>;
}

type Status = ReturnType<typeof useMcpStatus>;
function serverActivity(server: McpServer, { operation, failure }: Status) {
  const active = operation?.name === server.name ? operation.action : undefined;
  const reason = failure?.name === server.name ? failure.reason : undefined;
  const failed = !!reason || server.status === "failed";
  return { active, failed, reason };
}

export function McpSection({ sessionId, sessionStatus, harness, onResource, webOnly }: {
  sessionId: string; sessionStatus?: SessionStatus; harness?: string;
  onResource?(server: string, name: string): void; webOnly?: boolean;
}) {
  const session = useWorkspace(s => s.sessions[sessionId]);
  const provider = harness ?? session?.harness;
  const mcp = useHarnessInfo(provider)?.capabilities.presentation?.mcp;
  const client = useConnection(s => s.client);
  const status = useMcpStatus(client, sessionId, sessionStatus ?? session?.status);
  const { servers, loading, error, operation, act, refresh } = status;
  const [selected, select] = useState<string>();
  const server = servers?.find(server => server.name === selected);
  const list = useRef<HTMLElement>(null);
  const returnTo = useRef<string>(undefined);
  useLayoutEffect(() => {
    if (!server && returnTo.current) {
      list.current?.querySelector<HTMLButtonElement>(`[data-mcp-name="${CSS.escape(returnTo.current)}"]`)?.focus();
      returnTo.current = undefined;
    }
  }, [server]);
  if (server) return <McpInspector key={server.name} server={server} state={status} sessionId={sessionId}
    harness={provider} resourcesUnavailable={mcp?.resourcesUnavailable} onResource={onResource}
    close={() => { returnTo.current = server.name; select(undefined); }} />;
  const shown = webOnly ? servers?.filter(server => server.scope === mcp?.webScope) : servers;
  const pending = servers?.find(server => server.pendingRestart);
  return <section ref={list}>
    <h4 className="details-heading">MCP servers
      {servers && <IconButton small icon={RefreshCw} label="Refresh MCP servers" size={12}
        onClick={() => void refresh?.()} disabled={loading || !!operation || !client} />}
    </h4>
    {!servers && !loading && <p className="details-note">
      <Button disabled={!client} onClick={() => void refresh?.()}>Check MCP servers</Button> (starts the session).
    </p>}
    {loading && !servers && <p className="details-note" role="status">Checking…</p>}
    {error && <p className="details-note sheet-error" role="alert">{error}</p>}
    {shown?.length === 0 && <p className="details-note">No MCP servers configured.</p>}
    {shown?.map(server => <McpRow key={server.name} server={server} status={status} onClick={() => select(server.name)} />)}
    {pending && <Button className="mcp-restart" variant="gray" disabled={!!operation || pending.restartQueued || !client}
      onClick={() => void act?.(pending.name, "restart")}>
      {pending.restartQueued ? "Restart requested after current turn" : "Restart session"}
    </Button>}
  </section>;
}

function McpInspector({ server, state, sessionId, harness, resourcesUnavailable, onResource, close }: {
  server: McpServer; state: Status; sessionId: string; harness?: string; resourcesUnavailable?: string;
  onResource?(server: string, name: string): void; close(): void;
}) {
  const client = useConnection(s => s.client);
  const { name, status, reconnect } = server;
  const { active, failed, reason } = serverActivity(server, state);
  const [inventory, setInventory] = useState<McpDetails>();
  const [error, setError] = useState("");
  useRequest([client, sessionId, harness, name, state.servers],
    () => harness ? client?.request("mcp.inspect", { harness, sessionId, name }) : undefined,
    data => { setInventory(data); setError(""); }, setError);
  const disabled = !!state.operation || !client;
  return <section>
    <Button autoFocus onClick={close}>Back to servers</Button>
    <h4 className="details-heading">{name}</h4>
    <div className="request-actions">
      {server.enabled !== undefined && <Button variant="gray" disabled={disabled}
        onClick={() => void state.act?.(name, "toggle", !server.enabled)}>{server.enabled ? "Turn off" : "Turn on"}</Button>}
      {(status === "needs-auth" || failed && server.canSignIn) && <Button variant="gray" disabled={disabled}
        onClick={() => void state.act?.(name, "login")}>
        Sign in via CLI</Button>}
      {reconnect && failed &&
        <Button variant="gray" disabled={disabled} onClick={() => void state.act?.(name, "reconnect")}>
          {reconnect === "all" ? "Reload all MCP servers" : "Reconnect"}</Button>}
    </div>
    {(active === "login" || active === "reconnect") && <p className="details-note" role="status">{active === "login" ? "Finish sign-in in the CLI"
      : "Reconnecting…"}</p>}
    {failed && !active && <p className="sheet-error" role="alert">{reason || server.detail || "The agent did not report a reason."}</p>}
    {state.error && <p className="sheet-error" role="alert">{state.error} <Button onClick={() => void state.refresh?.()}>Refresh status</Button></p>}
    {error && <p className="sheet-error" role="alert">{error}</p>}
    {harness && !inventory && !error && <p className="sheet-note" role="status">Loading inventory…</p>}
    {inventory && <>
      <h5 className="form-group-title">Tools</h5>
      {inventory.tools.map(tool => <p className="sheet-text" key={tool.name}>{tool.name}{tool.description && " · " + tool.description}</p>)}
      {!inventory.tools.length && <p className="sheet-note">No tools reported.</p>}
      {resourcesUnavailable && !inventory.resources && <p className="sheet-note">{resourcesUnavailable}</p>}
      {inventory.resources && <><h5 className="form-group-title">Resources</h5>
        {!inventory.resources.length && <p className="sheet-note">No resources reported.</p>}
        {inventory.resources.map((resource, index) => <div key={index} className="native-setting-line">
          <span title={resource.description}>{resource.name}{resource.template ? " (template)" : ""}</span>
          {onResource && !resource.template && <Button onClick={() => onResource(name, resource.name)}>Add to composer</Button>}
        </div>)}</>}
    </>}
  </section>;
}
