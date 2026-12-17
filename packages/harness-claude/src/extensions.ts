import { reviewVersion } from "@terret/harness-api";
import type { ExtensionAction, ExtensionList, ExtensionRow, PluginDetails } from "@terret/protocol";

export type PluginCommand = (args: string[], input?: string) => Promise<string>;
type Installed = { id: string; scope: string; enabled: boolean; displayName?: string; summary?: string };
type Available = { pluginId: string; name: string; description?: string; marketplaceName: string; source?: { url?: string } | string };

export async function listPlugins(run: PluginCommand, project?: string): Promise<ExtensionList> {
  const help = await run(["--help"]);
  const marketHelp = /^\s+marketplace\s/m.test(help) ? await run(["marketplace", "--help"]) : "";
  if (!/^\s+list\s/m.test(help)) return { rows: [], note: "Plugin discovery is unavailable in this Claude Code version." };
  const listHelp = await run(["list", "--help"]);
  const args = /--available\b/.test(listHelp) ? ["list", "--json", "--available"] : ["list", "--json"];
  const listed = JSON.parse(await run(args)) as Installed[] | { installed: Installed[]; available?: Available[] };
  const inventory = Array.isArray(listed) ? { installed: listed } : listed;
  const rows: ExtensionRow[] = inventory.installed.filter(p => typeof p.id === "string" && typeof p.enabled === "boolean").map(p => ({
    id: p.id, name: p.displayName || p.id.split("@")[0]!, source: p.id.split("@")[1], scope: p.scope, enabled: p.enabled,
    description: p.summary, details: /^\s+details\s/m.test(help) || undefined, toggle: (p.scope === "user" || !!project && ["project", "local"].includes(p.scope)) &&
      (p.enabled ? /^\s+disable\s/m : /^\s+enable\s/m).test(help),
  }));
  const installed = new Set(rows.map(row => row.id));
  for (const p of inventory.available ?? []) {
    if (!p.pluginId || !p.name || !p.marketplaceName || installed.has(p.pluginId)) continue;
    rows.push({ id: p.pluginId, name: p.name, source: p.marketplaceName, sourceFingerprint: reviewVersion([p.marketplaceName, p.source]),
      scope: project ? "project" : "user", description: p.description, details: /^\s+details\s/m.test(help) || undefined, install: /^\s+install(?:\||\s)/m.test(help) });
  }
  const markets: unknown = /^\s+list\s/m.test(marketHelp) ? JSON.parse(await run(["marketplace", "list", "--json"])) : undefined;
  const marketplaces = Array.isArray(markets) ? markets.flatMap(market => typeof market?.name === "string"
    ? [{ name: market.name, scope: typeof market.scope === "string" ? market.scope : undefined,
      editable: market.scope === "user" || !!project && ["project", "local"].includes(market.scope),
      refreshable: market.scope === "user" && markets.filter(item => item?.name === market.name).length === 1 }] : []) : [];
  return { rows, ...(marketplaces.length && { marketplaces }) };
}

async function claudePluginOptions(run: PluginCommand, id: string): Promise<PluginDetails["options"]> {
  const output = await run(["configure", "--json", "--", id]);
  const result = JSON.parse(output) as { schema?: Record<string, { title?: string; description?: string; sensitive?: boolean;
    secret?: boolean; type?: string; options?: string[] }>; configured?: string[]; choices?: Record<string, string[]> };
  return Object.entries(result.schema ?? {}).map(([key, field]) => {
    const secret = !!(field.sensitive || field.secret || field.type === "password" || /token|credential|secret|password|api.?key/i.test(key));
    return { key, label: field.title ?? key, configured: result.configured?.includes(key) ?? false, secret,
      ...(secret ? {} : { description: field.description, choices: result.choices?.[key] ?? field.options }) };
  });
}

export async function claudePluginDetails(run: PluginCommand, id: string, scope: string, project?: string): Promise<PluginDetails> {
  const row = (await listPlugins(run, project)).rows.find(item => item.id === id && item.scope === scope);
  if (!row) throw new Error("This plugin is no longer listed.");
  const [details, options] = await Promise.all([
    run(["details", "--", row.id]).catch(() => row.description ?? row.name),
    row.toggle && row.enabled !== undefined ? claudePluginOptions(run, row.id).catch(() => []) : [],
  ]);
  return { details: [details], options };
}

export async function changePlugin(run: PluginCommand, action: ExtensionAction, project?: string) {
  const scope = project ? "project" : "user";
  if (action.type === "marketUpdate" || action.type === "marketRemove") {
    const { marketplaces } = await listPlugins(run, project);
    const row = marketplaces?.find(item => item.name === action.name && item.editable && item.scope === action.scope);
    if (!row || action.type === "marketUpdate" && !row.refreshable) throw new Error("Choose a writable marketplace.");
    return action.type === "marketUpdate" ? await run(["marketplace", "update", "--", row.name])
      : await run(["marketplace", "remove", "--scope", action.scope!, "--", row.name]);
  }
  if (action.type === "import" || action.type === "toggle" && action.kind !== "plugins") throw new Error("Choose a plugin.");
  const { rows } = await listPlugins(run, project);
  if (action.type === "pluginUpdate" || action.type === "pluginRemove" || action.type === "pluginConfigure") {
    const row = rows.find(item => item.id === action.id && item.scope === action.scope && item.toggle && item.enabled !== undefined);
    if (!row) throw new Error("Choose a writable installed plugin.");
    if (action.type === "pluginConfigure") {
      const option = (await claudePluginOptions(run, row.id)).find(option => option.key === action.key);
      if (!option || option.secret || option.choices && !option.choices.includes(action.value)) throw new Error("Choose a valid plugin option.");
      await run(["configure", "--values-stdin", "--", row.id], JSON.stringify({ [action.key]: action.value }));
      return "Plugin option saved.";
    }
    return await run([action.type === "pluginUpdate" ? "update" : "uninstall", "--scope", action.scope, "--", row.id]);
  }
  if (action.type === "install") {
    const row = rows.find(p => p.id === action.id && p.install && p.name === action.name && p.sourceFingerprint === action.sourceFingerprint);
    if (!row || !action.confirmed) throw new Error("Confirm the plugin and its current source.");
    return await run(["install", "--scope", scope, "--", row.id]) || "Plugin installed.";
  }
  if (action.type !== "toggle") throw new Error("Choose a plugin action.");
  const row = rows.find(p => p.id === action.id && p.scope === action.scope && p.toggle);
  if (!row) throw new Error("Choose an installed plugin in a writable scope.");
  return await run([action.enabled ? "enable" : "disable", "--scope", row.scope, "--", row.id]) || "Plugin preference saved.";
}
