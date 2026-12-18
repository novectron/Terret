import { useState } from "react";
import { useWorkspace } from "../state/workspace.ts";
import { effectiveCapabilities } from "../state/effective-capabilities.ts";
import { HarnessLogo } from "../ui/HarnessLogo.tsx";
import { RefreshCw } from "lucide-react";
import { Button, FormRow, IconButton } from "../ui/primitives.tsx";
import { McpSettings } from "./McpSettings.tsx";

export function McpManager({ editAgent }: { editAgent(id: string): void }) {
  const projects = useWorkspace(s => s.projects);
  const agents = useWorkspace(s => s.harnesses);
  const [project, select] = useState("");
  const [revision, refresh] = useState(0);
  const supported = agents.filter(h => effectiveCapabilities(h).presentation?.mcp?.transports.length);
  return <>
    <div className="mcp-heading">
      <h3 className="form-group-title">MCP servers</h3>
      <IconButton icon={RefreshCw} size={14} label="Refresh servers" onClick={() => refresh(n => n + 1)} />
    </div>
    <div className="form-group">
      <FormRow label="Configuration" help={project ? "Project files may be shared through Git." : "Changes also apply outside Terret."}>
        <select aria-label="MCP project" value={project} onChange={e => select(e.target.value)}>
          <option value="">User settings</option>
          {projects.filter(p => !p.discovered && !p.hidden).map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
      </FormRow>
    </div>
    <h3 className="form-group-title">Agents</h3>
    <div className="form-group mcp-agents">
      {agents.map(h => supported.includes(h) ? <section key={h.id + project}>
        <McpSettings harness={h.id} projectId={project || undefined} manager={{ agents: supported, revision, refresh: () => refresh(n => n + 1) }} />
      </section> : h.customAgent && <FormRow key={h.id} label={<span className="agent-heading"><HarnessLogo harness={h.id} size={18} />{h.displayName}</span>}>
        <Button onClick={() => editAgent(h.id)}>Choose MCP settings file…</Button>
      </FormRow>)}
    </div>
  </>;
}
