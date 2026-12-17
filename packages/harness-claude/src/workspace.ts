import { folderKey } from "@terret/platform";
import { settingsValues } from "./setting-fields.ts";
import { filterEscalatingDefaultMode, resolveSettings } from "@anthropic-ai/claude-agent-sdk";
import { isObject } from "@terret/harness-api";
import { type EffectiveWorkspace, type NativeLayer } from "@terret/protocol";
import type { QueryLike } from "./query-types.ts";

export async function claudeWorkspace(query: QueryLike | undefined, cwd: string, extraRoots: string[]): Promise<EffectiveWorkspace> {
  const raw = await query?.listPermissionRules().catch(() => undefined);
  const state = isObject(raw) && isObject(raw.state) ? raw.state : undefined;
  const directories = state?.workspaceDirectories;
  if (typeof state?.originalCwd !== "string" || !Array.isArray(directories)) {
    return { cwd, extraRoots, note: "Claude Code did not confirm the requested working folders." };
  }
  const reportedRoots = directories.flatMap(dir => isObject(dir) && typeof dir.path === "string" && typeof dir.source === "string"
    ? [{ path: dir.path, source: dir.source, ...((dir.source === "cliArg" || dir.source === "session") && { sessionGrant: true as const }) }] : []);
  const current = state.originalCwd;
  const requested = new Set(extraRoots.map(folderKey));
  const launched = new Set(reportedRoots.filter(dir => dir.source === "cliArg").map(dir => folderKey(dir.path)));
  const confirmed = folderKey(current) === folderKey(cwd) && requested.size === launched.size &&
    [...requested].every(root => launched.has(root));
  return { cwd: current, extraRoots, reportedRoots,
    ...(!confirmed && { note: "Claude Code did not confirm the requested working folders." }) };
}

const labels: Record<string, string> = {
  user: "User", userSettings: "User", project: "Project", projectSettings: "Project",
  local: "Local", localSettings: "Local", managed: "Managed policy", policySettings: "Managed policy",
  flag: "Session settings", flagSettings: "Session settings", cliArg: "Launch arguments",
};

export async function resolvedClaudeSettings(cwd?: string) {
  const report = await resolveSettings({ cwd }).catch(() => undefined);
  const managed = report?.sources.filter(source => source.source === "managed") ?? [];
  return { report, managed, managedRulesOnly: managed.some(source => source.settings.allowManagedPermissionRulesOnly === true) };
}

export function claudeResolvedLayers({ report, managed }: Awaited<ReturnType<typeof resolvedClaudeSettings>>): NativeLayer[] {
  if (!report) return [];
  const values = settingsValues(filterEscalatingDefaultMode(report));
  const policyLayers = managed
    .map(source => ({ label: "Managed policy", file: source.path, values: settingsValues(source.settings), overridden: {} }));
  const note = report.machinePolicy?.didNotLoad || report.sources.some(source => source.source === "managed" && source.settings.policyHelper)
    ? "Some managed settings are only reported by the running CLI." : undefined;
  return [{ kind: "effective", label: "Resolved settings files", values, overridden: {}, note }, ...policyLayers];
}

export async function claudeLiveLayers(query: QueryLike | undefined): Promise<NativeLayer[]> {
  if (!query) return [];
  const [settings, ruleReport, init] = await Promise.all([
    query.getSettings().catch(() => undefined),
    query.listPermissionRules().catch(() => undefined),
    query.reinitialize().catch(() => undefined),
  ]);
  const report = isObject(settings) ? settings : undefined;
  const values = settingsValues(report?.effective);
  if (typeof init?.current_permission_mode === "string") values["Active mode"] = init.current_permission_mode;
  if (typeof init?.sandbox_enabled === "boolean") values["Active sandbox"] = init.sandbox_enabled ? "Enabled" : "Disabled";
  const missing = [
    ...(!isObject(report?.effective) ? ["effective settings"] : []),
    ...(!("Active mode" in values) ? ["active mode"] : []),
    ...(!("Active sandbox" in values) ? ["active sandbox"] : []),
  ];
  const result: NativeLayer[] = [{ kind: "effective", label: "Effective in this session", values, overridden: {},
    note: missing.length ? "Claude Code did not report " + missing.join(", ") + "." : undefined }];
  if (Array.isArray(report?.sources)) for (const source of report.sources) {
    if (!isObject(source) || typeof source.source !== "string") continue;
    const entries = settingsValues(source.settings);
    if (Object.keys(entries).length) result.push({ label: labels[source.source] ?? source.source, values: entries, overridden: {} });
  }
  if (isObject(ruleReport) && isObject(ruleReport.state) && Array.isArray(ruleReport.state.rules)) {
    const rules: NativeLayer = { label: "Rules reported by Claude Code", values: {}, overridden: {} };
    for (const row of ruleReport.state.rules) {
      if (!isObject(row) || typeof row.rule !== "string" || typeof row.source !== "string" ||
          !["allow", "ask", "deny"].includes(String(row.behavior))) continue;
      const key = labels[row.source] ?? row.source;
      const bucket = rules.values[key] ??= [];
      if (Array.isArray(bucket)) bucket.push(String(row.behavior) + " · " + row.rule.replace(/[\u0000-\u001f\u007f]/g, "?") +
        (row.notInEffect ? " (ignored by policy)" : ""));
    }
    if (Object.keys(rules.values).length) result.push(rules);
  } else {
    result.push({ label: "Rules reported by Claude Code", values: {}, overridden: {}, note: "Claude Code did not report permission rules." });
  }
  return result;
}
