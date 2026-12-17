import { isObject } from "@terret/harness-api";
import type { NativeLayer, NativeSettingDescriptor } from "@terret/protocol";

const effort = ["low", "medium", "high", "xhigh"];
const booleans = ["true", "false"];

export const nativeSettings: Record<string, NativeSettingDescriptor> = {
  model: { label: "Model", choices: "models" },
  effortLevel: { label: "Default effort", readOnlyInUser: true, values: effort },
  modelEffort: { label: "Effort for model", modelScoped: true, valueLabelPrefix: "Effort for ", values: effort },
  "permissions.defaultMode": { label: "Permission mode",
    values: ["default", "acceptEdits", "auto", "plan", "dontAsk", "bypassPermissions"] },
  "permissions.allow": { label: "Allow rules", rules: true },
  "permissions.ask": { label: "Ask rules", rules: true },
  "permissions.deny": { label: "Deny rules", rules: true },
  "sandbox.enabled": { label: "Sandbox setting", values: booleans },
  outputStyle: { label: "Output style", choices: "outputStyles" },
  autoMemoryEnabled: { label: "Auto memory", values: booleans },
  autoCompactEnabled: { label: "Auto-compact", values: booleans },
  autoCompactWindow: { label: "Auto-compact window (tokens)" },
};

export const claudeFields = Object.keys(nativeSettings);
export const settingChoices = Object.fromEntries(Object.entries(nativeSettings).flatMap(([key, setting]) =>
  setting.values ? [[key, setting.values] as const] : []));

const diagnosticFields = [...claudeFields, "allowManagedPermissionRulesOnly", "disableAutoMode", "permissions.disableBypassPermissionsMode",
    "sandbox.filesystem.allowWrite", "sandbox.filesystem.denyWrite", "sandbox.filesystem.denyRead",
    "sandbox.network.allowedDomains", "sandbox.network.deniedDomains"];

export function settingsValues(settings: unknown, fields: readonly string[] = diagnosticFields): NativeLayer["values"] {
  const entries = fields.flatMap<[string, string | string[]]>(key => {
      const value = key.split(".").reduce<unknown>((parent, part) => isObject(parent) ? parent[part] : undefined, settings);
      if (Array.isArray(value) && value.every(v => typeof v === "string")) return [[key, value]];
      if (typeof value === "string" || typeof value === "boolean" || typeof value === "number") return [[key, String(value)]];
      return [];
    });
  return Object.fromEntries(entries);
}
