import { claudeFields, settingsValues } from "./setting-fields.ts";
import { claudeConfigPaths } from "./configuration.ts";
import { join } from "node:path";
import { NativeScope, type NativeLayer } from "@terret/protocol";
import { isObject, readSettingsFile, scopedFile } from "@terret/harness-api";

export function claudeSettingsRoot(scope: NativeScope, project?: string) {
  if (scope === "user") return claudeConfigPaths().settingsDir;
  if (!project) throw new Error("Choose a project for this scope.");
  return project;
}

export function claudeSettingsFile(scope: NativeScope, project?: string) {
  const root = claudeSettingsRoot(scope, project);
  return scope === "user" ? join(root, "settings.json") :
    join(root, ".claude", scope === "local" ? "settings.local.json" : "settings.json");
}

export function claudeLayers(project?: string) {
  const layers: NativeLayer[] = [];
  for (const scope of NativeScope.options) {
    if (scope !== "user" && !project) continue;
    const file = claudeSettingsFile(scope, project);
    const layer: NativeLayer = { scope, label: scope[0]!.toUpperCase() + scope.slice(1), file, values: {}, overridden: {} };
    try {
      const { data, version } = readSettingsFile(scopedFile(claudeSettingsRoot(scope, project), file));
      layer.version = version;
      layer.values = settingsValues(data, claudeFields);
      if (isObject(data.modelSettings)) for (const [model, entry] of Object.entries(data.modelSettings)) {
        if (isObject(entry) && typeof entry.effortLevel === "string") layer.values["modelEffort." + model] = entry.effortLevel;
      }
      for (const key of Object.keys(layer.values)) {
        if (key === "permissions.allow" || key === "permissions.ask" || key === "permissions.deny") continue;
        for (const lower of layers) if (Object.hasOwn(lower.values, key)) lower.overridden[key] = layer.label;
      }
    } catch (err) { layer.note = err instanceof Error ? err.message : String(err); }
    layers.push(layer);
  }
  return layers;
}
