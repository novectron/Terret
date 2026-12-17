import type { ExtensionList } from "@terret/protocol";
import { editSettingsFile, isObject, readSettingsFile } from "@terret/harness-api";
import { claudeSettingsFile } from "./settings-files.ts";

/** Include disabled skills even when the CLI omits them from command discovery. */
export function scopedSkills(list: ExtensionList, project?: string): ExtensionList {
  const scope = project ? "local" : "user";
  const rows = new Map(list.rows.map(row => [row.id, row]));
  for (const layer of ["user", "project", "local"] as const) {
    if (!project && layer !== "user") continue;
    const file = claudeSettingsFile(layer, project);
    const { data, version } = readSettingsFile(file);
    if (data.skillOverrides !== undefined && !isObject(data.skillOverrides)) throw new Error("Expected skillOverrides to contain an object.");
    for (const [name, value] of Object.entries(data.skillOverrides ?? {})) {
      const row = rows.get(name) ?? { id: name, name, scope, toggle: true };
      rows.set(name, { ...row, enabled: value !== "off" });
    }
    if (layer === scope) for (const row of rows.values()) {
      row.version = version;
      row.scope = scope;
    }
  }
  return { ...list, rows: [...rows.values()] };
}

export function setSkillPreference(action: { id: string; enabled: boolean; scope: string; version?: string }, skills: ExtensionList, project?: string) {
  const scope = project ? "local" : "user";
  if (!action.version || action.scope !== scope) throw new Error("Choose a skill in the selected scope.");
  if (!skills.rows.some(row => row.id === action.id && row.toggle)) throw new Error("This skill is unavailable.");
  editSettingsFile(claudeSettingsFile(scope, project), action.version, ["skillOverrides", action.id], action.enabled ? "on" : "off");
  return "Skill preference saved.";
}
