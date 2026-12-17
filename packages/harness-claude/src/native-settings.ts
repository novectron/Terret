import { nativeSettings } from "./setting-fields.ts";
import { checkVersion, editSettingsFile, isObject, readSettingsFile, scopedFile, type Harness } from "@terret/harness-api";
import { type NativeEdit } from "@terret/protocol";
import { claudeSettingsFile, claudeSettingsRoot } from "./settings-files.ts";
import { resolvedClaudeSettings } from "./workspace.ts";

export async function writeNativeSetting(cwd: string | undefined, edit: NativeEdit,
  context: Parameters<NonNullable<NonNullable<Harness["configuration"]>["write"]>>[2],
  writeDefault: (cwd: string, edit: NativeEdit) => Promise<void>) {
  const file = claudeSettingsFile(edit.scope, cwd);
  if (file !== edit.file || !Object.hasOwn(nativeSettings, edit.key)) throw new Error("Choose a CLI settings file and scope.");
  const { values, rules } = nativeSettings[edit.key]!;
  const rule = !!rules;
  if (rule !== !!edit.ruleAction || rule && edit.value === null ||
      edit.key === "modelEffort" && (!edit.model || !edit.value || edit.scope !== "user") ||
      edit.key === "autoCompactWindow" && edit.value !== null && (!/^\d+$/.test(edit.value) ||
        !Number.isSafeInteger(Number(edit.value)) || Number(edit.value) < 100000) ||
      values && edit.value !== null && !values.includes(edit.value))
    throw new Error("Choose a valid setting value.");
  const root = claudeSettingsRoot(edit.scope, cwd);
  const { data, version } = readSettingsFile(scopedFile(root, file));
  checkVersion(version, edit.version);
  if (edit.key === "modelEffort" || edit.scope === "local" && edit.key === "outputStyle" && edit.value !== null) {
    if (edit.key === "outputStyle" && edit.value && cwd && await context.applyLive(edit)) return "Output style saved and applied.";
    await writeDefault(cwd ?? context.chatDirectory, edit);
    return "Default saved.";
  }
  if (edit.key === "effortLevel" && edit.scope === "user") throw new Error("Choose the model for this effort default.");
  if (rule) {
    if ((await resolvedClaudeSettings(cwd)).managedRulesOnly)
      throw new Error("Permission rules are controlled by your organization.");
    const list = edit.key === "permissions.allow" ? "allow" : edit.key === "permissions.ask" ? "ask" : "deny";
    const rules = isObject(data.permissions) ? data.permissions[list] : undefined;
    const next = editRules(rules, edit);
    editSettingsFile(file, version, ["permissions", list], next, root);
    return "Rule saved to the selected scope. The CLI applies it when it reloads settings.";
  } else {
    const value = edit.value === null ? undefined : edit.key === "autoCompactWindow" ? Number(edit.value)
      : edit.key === "autoMemoryEnabled" || edit.key === "autoCompactEnabled" || edit.key === "sandbox.enabled" ? edit.value === "true" : edit.value;
    editSettingsFile(file, version, edit.key.split("."), value, root);
  }
  return "Saved. Applies on next start.";
}

function editRules(value: unknown, edit: NativeEdit): string[] {
  if (value !== undefined && (!Array.isArray(value) || !value.every(v => typeof v === "string")))
    throw new Error("This rule list has an unexpected format. Open the file to edit it.");
  const rules: string[] = value ?? [];
  if (edit.ruleAction === "remove") return rules.filter(r => r !== edit.value);
  return rules.includes(edit.value!) ? rules : [...rules, edit.value!];
}
