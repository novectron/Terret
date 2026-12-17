import { join, dirname } from "node:path";
import { agentPath, readAgent as read, saveAgent as save, scopedFile } from "@terret/harness-api";
import type { AgentScope, ExtensionRow } from "@terret/protocol";
import { lstatSync, readdirSync } from "node:fs";
import { claudeSettingsFile } from "./settings-files.ts";

function directory(scope: AgentScope, project?: string) {
  if (scope === "project" && !project) throw new Error("Choose a project folder.");
  const base = dirname(claudeSettingsFile(scope, project));
  const dir = join(base, "agents");
  scopedFile(scope === "project" ? project! : base, dir);
  return dir;
}

export function readAgent(scope: AgentScope, project: string | undefined, filename: string) {
  return read(agentPath(directory(scope, project), filename, ".md"));
}

export function saveAgent(scope: AgentScope, project: string | undefined, filename: string, version: string, text: string | null) {
  save(agentPath(directory(scope, project), filename, ".md"), version, text, text => {
    if (!/^\uFEFF?---[ \t]*\r?\n[\s\S]+?\r?\n---[ \t]*(?:\r?\n|$)/.test(text))
      throw new Error("Include YAML front matter between two --- lines.");
  });
}

export function claudeAgentRows(native: ExtensionRow[], project?: string): ExtensionRow[] {
  const files: ExtensionRow[] = [];
  for (const scope of ["user", "project"] as const) {
    if (scope === "project" && !project) continue;
    const dir = directory(scope, project);
    if (!lstatSync(dir, { throwIfNoEntry: false })) continue;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !/\.md$/i.test(entry.name)) continue;
      const file = agentPath(dir, entry.name, ".md");
      if (lstatSync(file).nlink !== 1) continue;
      const { text } = readAgent(scope, project, entry.name);
      const header = text.split(/^---[ \t]*\r?$/m)[1];
      const name = header?.match(/^name:[ \t]*["']?([^\r\n"'#]+?)["']?[ \t]*(?:#.*)?$/m)?.[1]?.trim() || entry.name.slice(0, -3);
      const agent = native.find(row => row.name === name);
      files.push({ id: file, name, scope, agentFile: entry.name, file, description: agent?.description });
    }
  }
  return [...files, ...native.filter(row => !files.some(file => file.name === row.name))];
}
