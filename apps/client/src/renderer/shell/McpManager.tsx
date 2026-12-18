import { useState } from "react";
import { useWorkspace } from "../state/workspace.ts";
import { effectiveCapabilities } from "../state/effective-capabilities.ts";
import { Button, FormRow } from "../ui/primitives.tsx";
import { McpSettings } from "./McpSettings.tsx";

export function McpManager({ editAgent }: { editAgent(id: string): void }) {
  const projects = useWorkspace(s => s.projects);
  const agents = useWorkspace(s => s.harnesses);
  const [project, select] = useState("");
  const [revision, refresh] = useState(0);
  const supported = agents.filter(h => effectiveCapabilities(h).presentation?.mcp?.transports.length);
  return <>
    <div className="form-group">
      <FormRow label="Configuration" help="User settings also apply outside Terret. Project settings may be shared in Git.">
        <select aria-label="MCP project" value={project} onChange={e => select(e.target.value)}>
          <option value="">User settings</option>
          {projects.filter(p => !p.discovered && !p.hidden).map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
        <Button onClick={() => refresh(n => n + 1)}>Refresh</Button>
      </FormRow>
    </div>
    {agents.map(h => supported.includes(h) ? <section key={h.id + project}>
      <h3 className="form-group-title">{h.displayName}</h3>
      <div className="form-group">
        <McpSettings harness={h.id} projectId={project || undefined} manager={{ agents: supported, revision, refresh: () => refresh(n => n + 1) }} />
      </div>
    </section> : h.customAgent && <FormRow key={h.id} label={h.displayName}>
      <Button onClick={() => editAgent(h.id)}>Choose MCP settings file…</Button>
    </FormRow>)}
  </>;
}
