import { codexFields, projectFields, settingChoices } from "./setting-fields.ts";
import { isObject, readVersionedText } from "@terret/harness-api";
import { canEditProjectTable, editProjectConfig } from "./project-config.ts";
import { basename, join } from "node:path";
import { type NativeEdit, type NativeLayer } from "@terret/protocol";
import type { ConfigLayerSource, ConfigValueWriteParams } from "./generated/protocol.ts";
import { readCodexConfig, writableUserLayer } from "./codex-config.ts";
import { permissionRequirements } from "./permissions.ts";
import { executionKey, executionLayers } from "./execution-rules.ts";
import { CodexRpcError, type CodexRpc } from "./rpc.ts";

function configValue(config: unknown, key: string) {
  return key.split(".").reduce<unknown>((parent, name) => isObject(parent) ? parent[name] : undefined, config);
}

function label(source: ConfigLayerSource): string {
  switch (source.type) {
    case "user": return source.profile ? `User (${source.profile})` : "User";
    case "project": return `Project (${source.dotCodexFolder})`;
    case "enterpriseManaged": return source.name;
    case "sessionFlags": return "Session flags";
    case "packagedDefaults": return "CLI defaults";
    case "system": return "System";
    default: return "Managed";
  }
}

export async function configLayers(rpc: CodexRpc, cwd?: string): Promise<NativeLayer[]> {
  const { config: effective, layers, origins } = await readCodexConfig(rpc, cwd, { layers: true });
  const keys = [...codexFields.filter(key => !executionKey(key)), "approvals_reviewer", "default_permissions",
    "sandbox_workspace_write", "permissions", "web_search", "model_provider"];
  const shown = layers.map(({ name, config, version, disabledReason }) => {
    const scope = name.type === "user" || name.type === "project" ? name.type : undefined;
    const file = name.type === "project" ? join(name.dotCodexFolder, "config.toml") : "file" in name ? name.file : undefined;
    // Codex’s writer only accepts the base user config. The project editor handles memory switches.
    const target = name.type === "user" && !name.profile && file && basename(file) === "config.toml";
    const projectFile = name.type === "project" && !disabledReason && file ? readVersionedText(file) : undefined;
    const memories = isObject(config) && isObject(config.memories);
    const memoryTable = projectFile && canEditProjectTable(projectFile.source, "memories", memories);
    const projectVersion = memoryTable && projectFile.version !== "missing" ? projectFile.version : undefined;
    const layer: NativeLayer = {
      label: label(name), file, scope, version: target && !disabledReason ? version : projectVersion,
      note: disabledReason ?? (projectFile && !memoryTable ? "Memory settings are read-only here."
        : projectVersion ? "Memory uses this project’s config." : scope && !target ? "Codex only supports writes to the user config. Open this file to edit it." : undefined),
      values: {}, overridden: {}, editableKeys: projectVersion ? projectFields : codexFields.filter(key => !executionKey(key)),
    };
    for (const key of keys) {
      const value = configValue(config, key);
      if (value == null) continue;
      layer.values[key] = typeof value === "string" ? value : JSON.stringify(value);
      const origin = origins[key];
      if (origin && (origin.version !== version || label(origin.name) !== layer.label)) layer.overridden[key] = label(origin.name);
    }
    return layer;
  });
  const values: NativeLayer["values"] = {};
  const sources: NativeLayer["overridden"] = {};
  for (const key of keys) {
    const value = configValue(effective, key);
    if (value == null) continue;
    values[key] = typeof value === "string" ? value : JSON.stringify(value);
    const origin = origins[key];
    const nested = [...new Set(Object.entries(origins).flatMap(([name, entry]) => entry && name.startsWith(key + ".") ? [label(entry.name)] : []))];
    if (origin || nested.length) sources[key] = origin ? label(origin.name) : nested.join(", ");
  }
  const [rules, requirements] = await Promise.all([executionLayers(layers), permissionRequirements(rpc)]);
  const policy = requirements && Object.fromEntries(Object.entries({
    "Allowed approval policies": requirements.allowedApprovalPolicies,
    "Allowed approval reviewers": requirements.allowedApprovalsReviewers,
    "Allowed sandbox modes": requirements.allowedSandboxModes,
    "Allowed permission profiles": requirements.allowedPermissionProfiles,
    "Default permission profile": requirements.defaultPermissions,
  }).flatMap(([key, value]) => value == null ? [] : [[key, typeof value === "string" ? value : JSON.stringify(value)]]));
  return [
    ...Object.keys(values).length ? [{ kind: "effective" as const, label: "Effective settings", values, overridden: sources }] : [],
    ...policy && Object.keys(policy).length ? [{ label: "Managed policy", values: policy, overridden: {} }] : [],
    ...shown, ...rules,
  ];
}

export async function writeConfigValue(rpc: CodexRpc, cwd: string | undefined, edit: NativeEdit): Promise<string> {
  if (executionKey(edit.key) || !codexFields.some(key => key === edit.key)) throw new Error("Choose a Codex setting.");
  const choices = settingChoices[edit.key];
  if (edit.ruleAction || edit.value !== null && choices && !choices.includes(edit.value)) throw new Error("Choose a valid setting value.");
  if (edit.scope === "project" && edit.key.startsWith("memories.")) {
    const { layers } = await readCodexConfig(rpc, cwd, { layers: true });
    const layer = layers.find(layer => layer.name.type === "project" && !layer.disabledReason &&
      join(layer.name.dotCodexFolder, "config.toml") === edit.file);
    if (!layer || layer.name.type !== "project") throw new Error("Choose a trusted project configuration.");
    const memory = isObject(layer.config) ? layer.config.memories : undefined;
    const key = edit.key.split(".")[1]!;
    editProjectConfig(edit.file, edit.version, "memories", { [key]: edit.value === null ? undefined : edit.value === "true" }, isObject(memory));
    return "Saved. Applies on next start.";
  }
  // A renderer can only select a writable file actually reported for this project.
  const layer = writableUserLayer((await readCodexConfig(rpc, cwd, { layers: true })).layers);
  if (edit.scope !== "user" || layer?.name.type !== "user" || layer.name.file !== edit.file || basename(edit.file) !== "config.toml") throw new Error("Choose the writable user config reported by Codex.");
  if (layer.version !== edit.version) throw new Error("The settings file changed. Review its latest values and try again.");
  const params: ConfigValueWriteParams = {
    keyPath: edit.key, value: edit.value !== null && edit.key.startsWith("memories.") ? edit.value === "true" : edit.value,
    mergeStrategy: "replace", filePath: layer.name.file, expectedVersion: edit.version,
  };
  return writeUserValue(rpc, params);
}

export async function writeUserValue(rpc: CodexRpc, params: ConfigValueWriteParams) {
  try {
    const result = await rpc.call("config/value/write", params);
    if (result.status === "okOverridden") return result.overriddenMetadata?.message ?? "Saved. A higher layer overrides this value.";
    if (result.status !== "ok") throw new Error("Codex did not confirm the write. Check the latest values.");
    return "Saved. Applies on next start.";
  } catch (err) {
    if (err instanceof CodexRpcError && /version|concurrent|conflict|modified|stale/i.test(err.message))
      throw new Error("The settings file changed. Review its latest values and try again.");
    throw err;
  }
}
