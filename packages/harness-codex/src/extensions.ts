import { isAbsolute } from "node:path";
import { isObject, reviewVersion } from "@terret/harness-api";
import type { ExtensionAction, ExtensionKind, ExtensionList, ExtensionRow, PluginDetails } from "@terret/protocol";
import type { CodexConnection } from "./connection.ts";
import { readCodexConfig, writableUserLayer } from "./codex-config.ts";
import type { PluginSource } from "./generated/protocol.ts";
import { writeUserValue } from "./native-settings.ts";
import { importRoles, listRoles } from "./roles.ts";

function sourceIdentity(marketplace: string, source?: PluginSource) {
  const location = source?.type === "git" ? [source.url, source.path, source.refName, source.sha]
    : source?.type === "npm" ? [source.package, source.registry, source.version]
    : source?.type === "local" ? [source.path] : [];
  return reviewVersion([marketplace, source?.type, location]);
}

function sourceLabel(marketplace: string, source?: PluginSource) {
  const kind = source?.type;
  return kind && kind !== "remote" ? marketplace + " (" + kind + ")" : marketplace;
}

export async function extensions(connection: CodexConnection, kind: ExtensionKind, project?: string): Promise<ExtensionList> {
  const { rpc } = connection;
  const cwds = project ? [project] : [connection.init.codexHome];
  if (kind === "agents") return listRoles(connection, project);
  if (kind === "skills") {
    const { data } = await rpc.call("skills/list", { cwds, forceReload: true });
    const rows = data.flatMap(entry => entry.skills.map(skill => ({
      id: skill.path, name: skill.name, description: skill.description, scope: skill.scope,
      enabled: skill.enabled, source: skill.path, toggle: true,
    })));
    return { rows };
  }
  return (await pluginCatalog(connection, project)).list;
}

async function pluginCatalog({ rpc, init }: CodexConnection, project?: string) {
  const cwds = project ? [project] : [init.codexHome];
  const [catalog, installed, config] = await Promise.all([
    rpc.call("plugin/list", { cwds }).catch(() => undefined),
    rpc.call("plugin/installed", { cwds }).catch(() => undefined),
    readCodexConfig(rpc, project, { layers: true }).catch(() => undefined),
  ]);
  const user = writableUserLayer(config?.layers ?? []);
  const userFile = user?.name.type === "user" ? user.name.file : undefined;
  const entries = new Map<string, { row: ExtensionRow; marketplace: string; pluginId: string }>();
  const marketplaces = [...(catalog?.marketplaces ?? []), ...(installed?.marketplaces ?? [])];
  for (const market of marketplaces) {
    for (const p of market.plugins) {
      const marketplace = market.path || market.name;
      const id = reviewVersion([marketplace, p.id]);
      const allowed = p.availability === "AVAILABLE" && !p.disabledReason;
      const row: ExtensionRow = { id, name: p.name, source: sourceLabel(market.name, p.source),
        sourceFingerprint: !p.installed || p.source && p.source.type !== "remote" ? sourceIdentity(marketplace, p.source) : undefined,
        scope: "user", description: p.interface?.shortDescription || undefined, details: true,
        ...(p.installed ? { enabled: p.enabled, toggle: !!userFile && allowed, version: user?.version, file: userFile }
          : { install: allowed && (p.installPolicy === "AVAILABLE" || p.installPolicy === "INSTALLED_BY_DEFAULT") }) };
      entries.set(id, { row, marketplace, pluginId: p.id });
    }
  }
  const errors = catalog?.marketplaceLoadErrors?.length;
  const marketRows = [...new Map(marketplaces.map(market => {
    const owners = (config?.layers ?? []).filter(layer => !layer.disabledReason && isObject(layer.config) &&
      isObject(layer.config.marketplaces) && Object.hasOwn(layer.config.marketplaces, market.name));
    const owner = owners.length === 1 ? owners[0] : undefined;
    const value = owner && isObject(owner.config) && isObject(owner.config.marketplaces) ? owner.config.marketplaces[market.name] : undefined;
    const editable = owner?.name.type === "user" && !owner.name.profile && isObject(value) && typeof value.source === "string";
    return [market.name, { name: market.name, editable, refreshable: editable && isObject(value) && value.source_type === "git",
      scope: owner?.name.type }];
  })).values()];
  const list: ExtensionList = { rows: [...entries.values()].map(entry => entry.row),
    ...(marketRows.length && { marketplaces: marketRows }),
    note: !catalog ? "Marketplace catalog unavailable." : errors ? "Codex could not load some marketplaces." : undefined };
  return { list, entries, userApps: isObject(user?.config) && isObject(user.config.apps) ? user.config.apps : {} };
}

function pluginParams(marketplace: string, name: string) {
  return { pluginName: name, ...(isAbsolute(marketplace) ? { marketplacePath: marketplace } : { remoteMarketplaceName: marketplace }) };
}

export async function codexPluginDetails(connection: CodexConnection, id: string, scope: string, project?: string): Promise<PluginDetails> {
  const { entries, userApps } = await pluginCatalog(connection, project);
  const entry = entries.get(id);
  if (!entry || entry.row.scope !== scope) throw new Error("This plugin is no longer listed.");
  const { row, marketplace } = entry;
  const { plugin } = await connection.rpc.call("plugin/read", pluginParams(marketplace, row.name));
  return {
    ...(row.version && { version: row.version }),
    details: [
      plugin.description ?? row.description ?? row.name,
      ...plugin.skills.map(skill => "Skill · " + skill.name),
      ...plugin.hooks.map(hook => "Hook · " + hook.eventName),
      ...plugin.mcpServers.map(name => "MCP server · " + name),
      ...plugin.apps.map(app => "App · " + app.name),
    ],
    options: row.toggle ? plugin.apps.filter(app => app.id).map(app => {
      const choice = userApps[app.id];
      const configured = isObject(choice) && typeof choice.enabled === "boolean";
      return { key: app.id, label: app.name ?? app.id, choices: ["on", "off"], configured,
        ...(configured && { value: choice.enabled ? "on" : "off" }) };
    }) : [],
  };
}

export async function changeExtension(connection: CodexConnection, action: ExtensionAction, project?: string) {
  const { rpc } = connection;
  if (action.type === "import") return importRoles(connection, project, action.scope, action.names);
  if (action.type === "toggle" && action.kind === "skills") {
    const { rows } = await extensions(connection, "skills", project);
    const row = rows.find(row => row.id === action.id);
    if (!row) throw new Error("This item is no longer in the catalog.");
    if (!row.toggle || action.scope !== "user") throw new Error("This item cannot be changed in this scope.");
    const { effectiveEnabled } = await rpc.call("skills/config/write", { path: row.id, enabled: action.enabled });
    return effectiveEnabled === action.enabled ? "Skill preference saved. Applies on next start." : "Saved. Another setting takes precedence on next start.";
  }
  const { list, entries } = await pluginCatalog(connection, project);
  if (action.type === "marketUpdate" || action.type === "marketRemove") {
    const market = list.marketplaces?.find(row => row.name === action.name && row.scope === action.scope && row.editable);
    if (!market || action.type === "marketUpdate" && !market.refreshable) throw new Error("Choose a writable marketplace.");
    if (action.type === "marketRemove") {
      await rpc.call("marketplace/remove", { marketplaceName: market.name });
      return "Marketplace removed.";
    }
    const result = await rpc.call("marketplace/upgrade", { marketplaceName: market.name });
    if (result.errors?.length) throw new Error("Codex could not refresh this marketplace.");
    return "Marketplace refreshed.";
  }
  if (!("id" in action)) throw new Error("Choose a plugin action.");
  const entry = entries.get(action.id);
  if (!entry) throw new Error("This item is no longer in the catalog.");
  const { row, marketplace, pluginId } = entry;
  const params = pluginParams(marketplace, row.name);
  if (action.type === "install") {
    if (!action.confirmed || !row.install || action.sourceFingerprint !== row.sourceFingerprint || action.name !== row.name) throw new Error("Confirm the plugin and marketplace.");
    await rpc.call("plugin/install", params);
    return "Plugin installed. Applies on next start.";
  }
  if (!row.toggle || action.scope !== "user") throw new Error("This item cannot be changed in this scope.");
  if (action.type === "pluginRemove") {
    await rpc.call("plugin/uninstall", { pluginId });
    return "Plugin removed. Applies on next start.";
  }
  if (action.type === "pluginUpdate") {
    if (!action.sourceFingerprint || row.sourceFingerprint !== action.sourceFingerprint) throw new Error("The plugin source changed. Review the current catalog.");
    const { plugin } = await rpc.call("plugin/read", params);
    if (!plugin.summary.source || plugin.summary.source.type === "remote" || sourceIdentity(marketplace, plugin.summary.source) !== action.sourceFingerprint)
      throw new Error("The plugin source changed. Review the current catalog.");
    const upgraded = await rpc.call("marketplace/upgrade", { marketplaceName: plugin.marketplaceName });
    if (upgraded.errors?.length) throw new Error("Codex could not refresh the plugin’s marketplace.");
    const { plugin: refreshed } = await rpc.call("plugin/read", params);
    if (refreshed.marketplaceName !== plugin.marketplaceName || refreshed.marketplacePath !== plugin.marketplacePath ||
        refreshed.summary.id !== plugin.summary.id || sourceIdentity(marketplace, refreshed.summary.source) !== action.sourceFingerprint)
      throw new Error("The refreshed plugin has a different source. Review it in the marketplace before installing.");
    await rpc.call("plugin/install", params);
    return "Plugin refreshed. Applies on next start.";
  }
  if (action.type === "pluginConfigure") {
    if (!row.file || !row.version || row.version !== action.version)
      throw new Error("The user config changed. Refresh the list.");
    const { plugin } = await rpc.call("plugin/read", params);
    if (!plugin.apps.some(app => app.id === action.key) || !["on", "off"].includes(action.value))
      throw new Error("Choose a configurable plugin app.");
    return writeUserValue(rpc, { filePath: row.file, expectedVersion: row.version,
      keyPath: "apps." + JSON.stringify(action.key) + ".enabled", value: action.value === "on", mergeStrategy: "replace" });
  }
  if (action.type !== "toggle") throw new Error("Choose a plugin action.");
  if (!row.file || !row.version || row.version !== action.version) throw new Error("The user config changed. Refresh the list.");
  return writeUserValue(rpc, { filePath: row.file, expectedVersion: row.version, keyPath: "plugins." + JSON.stringify(pluginId) + ".enabled",
    value: action.enabled, mergeStrategy: "replace" });
}
