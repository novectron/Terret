import type { ServerNotification, HookMetadata } from "./generated/protocol.ts";
import { folderKey } from "@terret/platform";
import { editableHook, editSettingsFile, editSettingsFileValues, hookExecutable, isObject, readSettingsFile, replaceHookFields, reviewVersion } from "@terret/harness-api";
import { hookTypeDescriptors, type HookChange, type HookInventory, type HookReveal, type NativeScope } from "@terret/protocol";
import { codexHookFiles } from "./configuration.ts";
import type { CodexRpc } from "./rpc.ts";

const events = ["PreModelRequest", "PostModelRequest", "PreToolUse", "PermissionRequest", "PostToolUse", "PreCompact",
  "PostCompact", "SessionStart", "SessionEnd", "UserPromptSubmit", "SubagentStart", "SubagentStop", "Stop", "Interrupt"];
const types = ["command", "mcp_tool"] as const;

function hookReview(hook: HookMetadata, event: string, definition: Record<string, unknown>) {
  const details = { event, matcher: hook.matcher, source: hook.sourcePath, definition,
    effective: { timeoutSec: hook.timeoutSec === undefined ? undefined : String(hook.timeoutSec),
      statusMessage: hook.statusMessage, additionalContextLimit: hook.additionalContextLimit,
      ...(hook.handlerType === "command" && { command: hook.command, async: hook.async }) } };
  return JSON.stringify(details, null, 2);
}

function definitionAt(data: Record<string, unknown>, hook: HookMetadata, event: string) {
  const groups = isObject(data.hooks) ? data.hooks[event] : undefined;
  if (!Array.isArray(groups)) return;
  const [groupIndex, hookIndex] = location(hook);
  const group: unknown = groups[groupIndex];
  if (!isObject(group) || !Array.isArray(group.hooks) || (group.matcher ?? "") !== (hook.matcher ?? "")) return;
  const definition: unknown = group.hooks[hookIndex];
  if (!isObject(definition)) return;
  if (definition?.type === "command" && hook.handlerType === "command" &&
      (definition.command === hook.command || definition.commandWindows === hook.command)) return definition;
  if (definition?.type === "mcp_tool" && hook.handlerType === "mcpTool" &&
      definition.server === hook.server && definition.tool === hook.tool) return definition;
}

async function read(rpc: CodexRpc, cwd: string) {
  const files = await codexHookFiles(rpc, cwd);
  const notices: string[] = [];
  const snapshots = new Map<"user" | "project", ReturnType<typeof readSettingsFile>>();
  for (const scope of ["user", "project"] as const) {
    const file = files[scope];
    if (!file) continue;
    try { snapshots.set(scope, readSettingsFile(file)); }
    catch { notices.push("Open " + file + " to review the hook settings."); }
  }
  const { data } = await rpc.call("hooks/list", { cwds: [cwd] });
  notices.push(...data.flatMap(entry =>
    entry.errors.map(error => "Codex could not read hooks from " + (error.path ?? "a configuration file") + ".")));
  for (const [scope, before] of snapshots) if (readSettingsFile(files[scope]!).version !== before.version)
    throw new Error("A hook file changed while reading it. Refresh the hook list.");
  const scopes = [...snapshots.keys()];
  const indexed = data.flatMap(entry => entry.hooks).map(hook => {
    const path = scopes.find(scope => folderKey(files[scope]!) === folderKey(hook.sourcePath));
    const canChange = !!files.config && !hook.isManaged && hook.trustStatus !== "managed";
    const event = hook.eventName[0]!.toUpperCase() + hook.eventName.slice(1);
    const snapshot = path ? snapshots.get(path) : undefined;
    const definition = snapshot ? definitionAt(snapshot.data, hook, event) : undefined;
    const command = hook.handlerType === "command";
    const canShowDetails = !!definition;
    return { hook, path, definition, row: {
      id: hook.key, event, scope: hook.source,
      matcher: hook.matcher ?? undefined, kind: hook.handlerType, source: hook.sourcePath,
      summary: command ? hookExecutable(hook.command ?? undefined)
        : hook.handlerType === "mcpTool" ? hook.server + " · " + hook.tool : "",
      editable: canChange && !!definition && !!editableHook(definition), trust: hook.trustStatus, nativeReview: !definition,
      canShowDetails,
      file: path && hook.handlerType === "mcpTool" ? hook.sourcePath
        : !path && (hook.source === "user" || hook.source === "project") && /[/\\]config\.toml$/i.test(hook.sourcePath)
        ? hook.sourcePath : undefined,
      version: snapshot && definition ? hook.currentHash + "/" + snapshot.version : hook.currentHash, enabled: hook.enabled,
    } };
  });
  return { files, scopes, indexed, notices };
}

export async function codexHooks(rpc: CodexRpc, cwd: string, runs: HookInventory["runs"]): Promise<HookInventory> {
  const { indexed, scopes, notices } = await read(rpc, cwd);
  return { rows: indexed.map(entry => entry.row), scopes, notices, events, types: [...types], hookTypes: hookTypeDescriptors(types), runs };
}

const disclosureProof = (cwd: string, id: string, version: string) => reviewVersion(["codex hook", cwd, id, version]);

export async function revealCodexHook(rpc: CodexRpc, cwd: string, reveal: HookReveal) {
  if (!("id" in reveal)) throw new Error("Choose an individual Codex hook.");
  const { indexed } = await read(rpc, cwd);
  const current = indexed.find(({ row }) => row.id === reveal.id && row.version === reveal.version && row.canShowDetails);
  if (!current?.definition) throw new Error("This hook changed or requires review in Codex.");
  return { definition: editableHook(current.definition), review: [hookReview(current.hook, current.row.event, current.definition)],
    proof: disclosureProof(cwd, reveal.id, reveal.version) };
}

function location(hook: HookMetadata) {
  const match = /:(\d+):(\d+)$/.exec(hook.key);
  if (!match) throw new Error("Codex did not report a hook location.");
  return [Number(match[1]), Number(match[2])] as const;
}

export async function changeCodexHook(rpc: CodexRpc, cwd: string, change: HookChange) {
  const { files, scopes, indexed } = await read(rpc, cwd);
  const current = "id" in change && change.id !== undefined
    ? indexed.find(({ row }) => row.id === change.id && row.version === change.version) : undefined;
  if ("id" in change && change.id !== undefined && (!current || current.hook.isManaged || current.row.trust === "managed"))
    throw new Error("This hook changed or is managed. Refresh the hook list.");
  if (change.action === "trust" || change.action === "toggle") {
    if (!current || !files.config || change.action === "toggle" && change.enabled && !change.confirmed)
      throw new Error("Review the current hook before enabling it.");
    if (change.action === "trust" || change.enabled) {
      if (current.row.nativeReview) throw new Error("Review this hook in Codex to see its full definition.");
      if (current.row.canShowDetails && change.proof !== disclosureProof(cwd, change.id, change.version))
        throw new Error("Show the hook details before trusting or enabling this hook.");
    }
    const key = "hooks.state." + JSON.stringify(current.hook.key) + ".";
    const value = change.action === "trust" ? current.hook.currentHash : change.enabled;
    const result = await rpc.call("config/value/write", {
      ...files.config, keyPath: key + (change.action === "trust" ? "trusted_hash" : "enabled"), value, mergeStrategy: "replace",
    });
    if (result.status !== "ok" && result.status !== "okOverridden") throw new Error("Codex did not confirm the hook change.");
    return "Hook preference saved.";
  }
  if (change.action === "scope") throw new Error("Choose an individual Codex hook.");
  if (change.action === "save" && change.definition.type !== "command" && change.definition.type !== "mcp_tool")
    throw new Error("Codex runs command and MCP tool hooks.");
  const scope: NativeScope = change.action === "save" ? change.scope : current?.path ?? "local";
  const file = scope !== "local" && scopes.includes(scope) ? files[scope] : undefined;
  if (!file || current && (current.path !== scope || !current.row.editable)) throw new Error("Choose a writable hooks.json scope.");
  const event = current?.row.event ?? (change.action === "save" ? change.event : "");
  if (!events.includes(event) || change.action === "save" && change.event !== event)
    throw new Error("Choose a supported event. Create a new hook to change an existing hook’s event.");
  const { data, version } = readSettingsFile(file);
  const groups = isObject(data.hooks) ? data.hooks[event] ?? [] : [];
  if (!Array.isArray(groups)) throw new Error("The hook list changed.");
  if (current) {
    const [groupIndex, hookIndex] = location(current.hook);
    const group: unknown = groups[groupIndex];
    if (!isObject(group) || !Array.isArray(group.hooks)) throw new Error("The hook group changed.");
    const previous = definitionAt(data, current.hook, event);
    if (!previous || JSON.stringify(previous) !== JSON.stringify(current.definition)) throw new Error("The hook changed.");
    const groupPath = ["hooks", event, groupIndex];
    if (change.action === "remove") {
      editSettingsFile(file, version, group.hooks.length === 1 ? groupPath : [...groupPath, "hooks", hookIndex], undefined);
    } else {
      if (change.matcher !== (group.matcher ?? "")) throw new Error("Create a new hook to change its matcher.");
      if (change.proof !== disclosureProof(cwd, current.row.id, current.row.version))
        throw new Error("Show the hook details before editing.");
      const path = [...groupPath, "hooks", hookIndex];
      const replacement = replaceHookFields(previous, change.definition);
      const keys = new Set([...Object.keys(previous), ...Object.keys(replacement)]);
      editSettingsFileValues(file, version, [...keys].filter(key => JSON.stringify(previous[key]) !== JSON.stringify(replacement[key]))
        .map(key => ({ path: [...path, key], value: replacement[key] })), { preserveComments: true });
    }
  } else if (change.action === "save") {
    const group = { ...(change.matcher && { matcher: change.matcher }), hooks: [change.definition] };
    const path = isObject(data.hooks) && Object.hasOwn(data.hooks, event) ? ["hooks", event, groups.length] : ["hooks", event];
    editSettingsFile(file, version, path, path.length === 3 ? group : [group]);
  } else throw new Error("Choose a hook.");
  // Codex computes the new hash. A changed definition remains untrusted until reviewed in the refreshed list.
  return "Hook file saved.";
}

/** Only the active solo thread contributes recent hook runs to its inventory. */
export class HookRuns {
  private runs: HookInventory["runs"] = [];

  completed({ run }: Extract<ServerNotification, { method: "hook/completed" }>["params"]) {
    this.runs = [{ event: run.eventName, source: run.sourcePath, outcome: run.status }, ...this.runs].slice(0, 40);
  }

  inventory(rpc: CodexRpc, cwd: string) {
    return codexHooks(rpc, cwd, this.runs);
  }
}
