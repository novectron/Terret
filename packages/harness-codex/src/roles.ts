import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { AgentScope, ExtensionList, ExtensionRow } from "@terret/protocol";
import type { CodexConnection } from "./connection.ts";
import { readCodexConfig } from "./codex-config.ts";
import type { ExternalAgentConfigImportCompletedNotification as ImportReceipt } from "./generated/protocol.ts";

function regularAgentDirectory(base: string) {
  return [base, join(base, "agents")].every(folder => {
    const stat = lstatSync(folder, { throwIfNoEntry: false });
    return !stat || stat.isDirectory();
  });
}

async function candidates({ rpc, init }: CodexConnection, project?: string) {
  const base = project ? join(project, ".codex") : init.codexHome;
  if (!base || !regularAgentDirectory(base)) return [];
  const { items } = await rpc.call("externalAgentConfig/detect",
    { includeHome: !project, cwds: project ? [project] : [], maxSessions: 0 });
  return items.filter(item => item.itemType === "SUBAGENTS" && (project ? item.cwd && resolve(item.cwd) === resolve(project) : !item.cwd)
    && item.details?.subagents?.every(a => typeof a.name === "string") && item.details.subagents.length);
}

export async function listRoles(connection: CodexConnection, project?: string): Promise<ExtensionList> {
  const { rpc, init } = connection;
  const rows: ExtensionRow[] = Object.entries({
    default: "General-purpose agent", worker: "Implementation and fixes", explorer: "Codebase exploration",
  }).map(([name, description]) => ({ id: name, name, description, scope: "Built-in" }));
  const layers = await readCodexConfig(rpc, project, { layers: true }).catch(() => undefined);
  for (const layer of layers?.layers ?? []) {
    const config = layer.config;
    if (!config || typeof config !== "object" || Array.isArray(config)) continue;
    const agents = config.agents;
    if (!agents || typeof agents !== "object" || Array.isArray(agents)) continue;
    for (const [name, role] of Object.entries(agents)) {
      if (!role || typeof role !== "object" || Array.isArray(role) || typeof role.config_file !== "string") continue;
      const file = layer.name.type === "project" ? join(layer.name.dotCodexFolder, "config.toml")
        : layer.name.type === "user" ? layer.name.file : undefined;
      rows.push({ id: layer.version + name, name, scope: layer.name.type, file, description: typeof role.description === "string" ? role.description : undefined });
    }
  }
  for (const [scope, base] of [["user", init.codexHome], ["project", project && join(project, ".codex")]] as const) {
    if (!base || !regularAgentDirectory(base)) continue;
    const dir = join(base, "agents");
    if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) continue;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".toml")) continue;
      const file = join(dir, entry.name);
      if (lstatSync(file).nlink !== 1) continue;
      const text = readFileSync(file, "utf8");
      const name = text.match(/^name\s*=\s*["']([\w.-]+)["']/m)?.[1] ?? entry.name;
      const description = text.match(/^description\s*=\s*"([^"\r\n]+)"[ \t]*(?:#.*)?$/m)?.[1];
      rows.push({ id: file, name, file, scope, description, agentFile: entry.name });
    }
  }
  const items = await candidates(connection, project).catch(() => []);
  const imports = items.map(item => ({ scope: (project ? "project" : "user") as AgentScope, names: item.details!.subagents.map(a => a.name) }));
  return { rows, imports };
}

export async function importRoles(connection: CodexConnection, project: string | undefined, scope: AgentScope, names: string[]) {
  const { rpc } = connection;
  if (scope !== (project ? "project" : "user")) throw new Error("Choose the detected import scope.");
  const selected = JSON.stringify([...names].sort());
  const item = (await candidates(connection, project)).find(i => JSON.stringify(i.details!.subagents.map(a => a.name).sort()) === selected);
  if (!item) throw new Error("The detected Claude agents changed. Refresh the list.");
  // The CLI may finish the copy before the request promise resumes.
  let id: string | undefined;
  const early = new Map<string, ImportReceipt>();
  let receive!: (value: ImportReceipt | undefined) => void;
  const receipt = new Promise<ImportReceipt | undefined>(resolve => { receive = resolve; });
  const unsubscribe = rpc.onServerNotification(n => {
    if (n.method !== "externalAgentConfig/import/completed") return;
    const result = n.params;
    if (!id) early.set(result.importId, result);
    else if (result.importId === id) receive(result);
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const response = await rpc.call("externalAgentConfig/import", { migrationItems: [item] });
    id = response.importId;
    timer = setTimeout(() => receive(undefined), 10_000);
    const completed = early.get(id) ?? await receipt;
    const result = completed?.itemTypeResults.find(r => r.itemType === "SUBAGENTS");
    if (!result) return "Import started. Refresh to see the imported roles.";
    const failures = result.failures.map(f => f.message).join(" ");
    const count = result.successes.length;
    return "Imported " + count + (count === 1 ? " subagent." : " subagents.") + (failures ? " " + failures : "");
  } finally { clearTimeout(timer); unsubscribe(); }
}
