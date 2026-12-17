import { join } from "node:path";
import { agentPath, readAgent as read, saveAgent as save, scopedFile } from "@terret/harness-api";
import type { AgentScope } from "@terret/protocol";

function directory(scope: AgentScope, project?: string, home?: string) {
  if (scope === "project" && !project) throw new Error("Choose a project folder.");
  const base = scope === "project" ? join(project!, ".codex") : home!;
  const dir = join(base, "agents");
  scopedFile(scope === "project" ? project! : base, dir);
  return dir;
}

export function readAgent(scope: AgentScope, project: string | undefined, filename: string, home?: string) {
  return read(agentPath(directory(scope, project, home), filename, ".toml"));
}

export function saveAgent(scope: AgentScope, project: string | undefined, filename: string, version: string, text: string | null, home?: string) {
  save(agentPath(directory(scope, project, home), filename, ".toml"), version, text, text => {
    if (!["name", "description", "developer_instructions"].every(key => new RegExp("^" + key + "\\s*=\\s*['\"]", "m").test(text)))
      throw new Error("Include name, description and developer_instructions in the TOML file.");
  });
}
