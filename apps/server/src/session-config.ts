import { registerMemory } from "./session-memory.ts";
import { isTeamMember, usesQueue } from "./session-membership.ts";
import type { Router } from "./router.ts";
import { readInstruction, saveInstruction } from "./instruction-files.ts";
import { folderKey } from "@terret/platform";
import { statSync } from "node:fs";
import { BusyError } from "@terret/harness-api";
import { ErrorCode, mergeAdapterOptions, RpcError, type NativeContext, type NativeEdit, type MemoryAction, type SessionSettings, type SessionSettingsPatch } from "@terret/protocol";
import { sessionMcpStatus } from "./session-mcp.ts";
import { storedLaunchSettings } from "./session-entry.ts";
import type { Entry, SessionCore } from "./session-core.ts";
import * as projects from "./projects.ts";
import * as registry from "./harness-registry.ts";

export async function nativeSettingsFolder(core: SessionCore, { harness, projectId, sessionId }: NativeContext) {
  const session = sessionId ? core.entry(sessionId).summary : undefined;
  if (session && (session.harness !== harness || projectId && projectId !== session.projectId))
    throw new RpcError(ErrorCode.InvalidParams, "Choose the session's CLI and project.");
  const path = session?.cwd ?? (projectId ? projects.projectForSession(core, projectId).path : undefined);
  if (path && !statSync(path, { throwIfNoEntry: false })?.isDirectory()) throw new Error("The project folder is unavailable.");
  if (!session && path) await projects.requireAddedFolder(core, path);
  return path;
}

export async function readNativeSettings(core: SessionCore, context: NativeContext, cwd?: string) {
  const live = context.sessionId ? core.entry(context.sessionId).live : undefined;
  const cli = registry.harness(core, context.harness);
  const stored = await cli.configuration?.layers?.(cwd) ?? [];
  const active = await live?.readSettingsLayers?.().catch(err => {
    core.log.warn("could not read live settings layers", { sessionId: context.sessionId, harness: context.harness, err: String(err) });
    return [];
  }) ?? [];
  if (cli.activeSettingsAuthoritative && active.length) return active;
  return [...active, ...stored];
}

export async function reloadExtensions(core: SessionCore, harness: string, kind: "plugins" | "skills", project?: string) {
  const updates = [...core.entries.values()].filter(({ summary }) => summary.harness === harness &&
    !isTeamMember(core, summary.id) && (!project || folderKey(summary.cwd) === folderKey(project)))
    .map(async entry => {
      const live = entry.live ?? await entry.starting;
      if (!live || live.needsRestart) return undefined;
      return await live.reloadExtensions?.(kind) ?? false;
    });
  const results = await Promise.allSettled(updates);
  const reloaded = results.some(r => r.status === "fulfilled" && r.value);
  const deferred = results.some(r => r.status === "rejected" || r.value === false);
  return deferred ? "Some sessions will apply the change on next start." : reloaded ? "Running sessions reloaded." : "Applies on next start.";
}

export async function applyLiveConfig(core: SessionCore, sessionId: string, cwd: string, edit: NativeEdit) {
  const { live, summary } = core.entry(sessionId);
  if (folderKey(summary.cwd) !== folderKey(cwd) || isTeamMember(core, sessionId) || live?.needsRestart) return false;
  return await live?.applyNativeConfig?.(edit) ?? false;
}

export async function updateSettings(core: SessionCore, sessionId: string, patch: SessionSettingsPatch): Promise<SessionSettings> {
  const entry = core.entry(sessionId);
  core.requireNativeHistory(sessionId);
  const team = isTeamMember(core, sessionId);
  const adapter = registry.harness(core, entry.summary.harness);
  const selectsPlan = patch.mode !== undefined && patch.mode === adapter.planPermission;
  if (patch.planMode !== undefined || selectsPlan) {
    if (team) throw new RpcError(ErrorCode.Conflict, "Plan mode is disabled for team members");
    if (entry.summary.archived) throw new RpcError(ErrorCode.Conflict, "Plan mode is unavailable in an archived session.");
    if (core.isBusy(entry)) throw new BusyError();
  }
  adapter.validatePermission?.(patch, team);
  if (!team && (patch.mode || patch.nativePermission) && (entry.summary.archived || core.isBusy(entry))) throw new BusyError();
  const options = adapter.sessionOptions;
  const changes = Object.entries(patch.adapterOptions ?? {});
  if (changes.length && adapter.capabilities.dynamicConfiguration) {
    if (team || entry.summary.archived || core.isBusy(entry)) throw new BusyError();
    const session = await core.lifecycle.ensureLive(entry);
    const descriptors = (await session.catalog?.())?.sessionOptions;
    for (const [key, value] of changes) {
      const option = descriptors?.find(o => o.id === key);
      if (!option || (option.control === "boolean" ? typeof value !== "boolean" : !option.choices.some(c => c.id === value)))
        throw new RpcError(ErrorCode.InvalidParams, (option?.label ?? key) + " is unavailable for this session.");
    }
    return session.updateSettings(patch);
  }
  const changedOptions = changes.map(([key, value]) => {
    const option = options?.[key];
    if (!option || option.scope === "solo" && team || option.scope === "unqueued" && usesQueue(core, entry)) {
      throw new RpcError(ErrorCode.InvalidParams, (option?.label ?? key) + " is unavailable for this session.");
    }
    try { option.validate?.(value); }
    catch (err) { throw err instanceof RpcError ? err : new RpcError(ErrorCode.InvalidParams, err instanceof Error ? err.message : String(err)); }
    return option;
  });
  if (changedOptions.some(option => option.persistence === "native"))
    return (await core.lifecycle.ensureLive(entry)).updateSettings(patch);
  const live = entry.live ?? (entry.starting && await entry.starting);
  if (live) return live.updateSettings(patch);
  // Dormant: remember for when it starts.
  const nextOptions = mergeAdapterOptions(entry.summary.settings.adapterOptions, patch.adapterOptions);
  const settings: SessionSettings = { ...entry.summary.settings, ...patch };
  if (nextOptions) settings.adapterOptions = nextOptions;
  else delete settings.adapterOptions;
  if (patch.mode !== undefined && !selectsPlan) {
    delete settings.permissionReport;
    if (!patch.nativePermission) delete settings.nativePermission;
  }
  if (patch.model !== undefined) delete settings.appliedModel;
  if (patch.model !== undefined || patch.effort !== undefined) delete settings.effortInfo;
  const permission = adapter.normalizePermission?.(entry.summary.settings, patch, team);
  if (permission) {
    settings.mode = permission.mode;
    settings.planMode = permission.planMode;
    if (!permission.inheritPermissionMode) delete settings.inheritPermissionMode;
  } else if (patch.mode !== undefined) {
    delete settings.inheritPermissionMode;
  }
  const invalidated = patch.model !== undefined ? Object.values(options ?? {}) : changedOptions;
  for (const option of invalidated) for (const key of option.invalidate ?? []) {
    delete (settings as Partial<SessionSettings>)[key];
  }
  const updatedAt = Date.now();
  core.repos.transaction(() => {
    if (adapter.updateDormantEffort) {
      const previous = core.repos.sessionSettings.effortState(sessionId);
      const next = adapter.updateDormantEffort(previous, entry.summary.settings, patch);
      if (next && next !== previous) core.repos.sessionSettings.saveEffortState(sessionId, next);
    }
    core.repos.sessions.updateSession(sessionId, { settings: storedLaunchSettings(adapter, settings), updatedAt });
  });
  core.updateSummary(entry, { settings, updatedAt }, false, false);
  if (entry.view) core.apply(entry, { type: "settings.updated", settings });
  return settings;
}

export function instructionEntry(core: SessionCore, id: string) {
  const entry = core.entry(id);
  if (!core.isSolo(entry)) throw new RpcError(ErrorCode.Conflict, "Available in solo sessions.");
  return entry;
}

export function instructionContext(core: SessionCore, id: string) {
  const { summary, live } = instructionEntry(core, id);
  return { harness: summary.harness, cwd: summary.cwd, home: live?.instructionHome?.() };
}

export async function instructionSources(core: SessionCore, id: string) {
  const entry = instructionEntry(core, id);
  if (!core.isSolo(entry, true)) return undefined;
  return (await core.lifecycle.ensureLive(entry)).instructionSources?.();
}

export async function configurationEntry(core: SessionCore, context: NativeContext & { sessionId: string }) {
  await nativeSettingsFolder(core, context);
  const entry = core.entry(context.sessionId);
  if (!core.isSolo(entry, true))
    throw new RpcError(ErrorCode.Conflict, "Open a solo session to manage its configuration.");
  return entry;
}

export async function configurationSession(core: SessionCore, context: NativeContext & { sessionId: string }) {
  return core.lifecycle.ensureLive(await configurationEntry(core, context));
}

export async function configurationTarget(core: SessionCore, context: NativeContext & { sessionId: string }) {
  const entry = await configurationEntry(core, context);
  return { cwd: entry.summary.cwd, live: entry.live };
}

export async function memory(core: SessionCore, id: string, action: MemoryAction) {
  const context = instructionContext(core, id);
  const adapter = registry.harness(core, context.harness);
  if (!adapter.capabilities.threadMemory) return null;
  const entry = core.entry(id);
  if (!core.isSolo(entry, true)) return null;
  if (!entry.live && action.kind !== "setMode") return await adapter.homeMemory?.(action) ?? null;
  const live = await core.lifecycle.ensureLive(entry);
  return await live.memory?.(action) ?? null;
}

export async function reloadOutputStyles(core: SessionCore, sessionId: string): Promise<SessionSettings> {
  const entry = core.entry(sessionId);
  if (!core.isSolo(entry))
    throw new RpcError(ErrorCode.InvalidParams, "Output styles require a solo session with CLI support.");
  const live = await core.lifecycle.ensureLive(entry);
  if (!live.reloadOutputStyles) throw new RpcError(ErrorCode.Conflict, "Output styles are unavailable for this session.");
  return live.reloadOutputStyles();
}

export async function mcpStatus(core: SessionCore, sessionId: string) {
  return (await sessionMcp(core, sessionId)).rows;
}

export async function sessionMcp(core: SessionCore, sessionId: string) {
  const entry = core.entry(sessionId);
  const live = await core.lifecycle.ensureLive(entry);
  const rows = await live.configuration?.mcpStatus?.() ?? [];
  if (isTeamMember(core, entry.summary.id)) return { rows: rows.map(row => ({ ...row, enabled: undefined })) };
  const toggles = registry.harness(core, entry.summary.harness).mcpOverrides === "toggle";
  const defaults = toggles ? await live.configuration?.mcpDefaults?.() : undefined;
  const choices = core.repos.sessionSettings.mcpChoices(sessionId);
  if (defaults) {
    for (const name of Object.keys(choices)) {
      if (!defaults.has(name)) core.repos.sessionSettings.setMcpChoice(sessionId, name, null);
    }
  }
  return { defaults, rows: sessionMcpStatus(rows, entry.launched.mcp, choices, toggles ? defaults ?? new Map() : undefined,
    entry.settingsRestartQueued) };
}

export async function mcpToggle(core: SessionCore, sessionId: string, name: string, enabled: boolean) {
  const entry = core.entry(sessionId);
  const { rows, defaults } = await sessionMcp(core, sessionId);
  const row = rows.find(server => server.name === name);
  if (isTeamMember(core, entry.summary.id) || !entry.live || row?.enabled === undefined) {
    throw new RpcError(ErrorCode.InvalidRequest, "This MCP server cannot be toggled for the session.");
  }
  core.repos.sessionSettings.setMcpChoice(sessionId, name, enabled === (defaults?.get(name) ?? true) ? null : enabled);
}

export async function restartForSettings(core: SessionCore, sessionId: string) {
  const entry = core.entry(sessionId);
  if (!registry.harness(core, entry.summary.harness).mcpOverrides || isTeamMember(core, entry.summary.id) || (!entry.live && !entry.starting)) return;
  const previous = entry.live;
  if (entry.settingsRestartQueued) return;
  if (!core.isBusy(entry)) {
    await core.lifecycle.ensureLive(entry, false, true);
    return;
  }
  // A turn can outlast the requesting client. Acknowledge now and resume once it drains.
  entry.settingsRestartQueued = true;
  const whenIdle = () => {
    if (entry.live === previous && core.isBusy(entry)) return;
    entry.dispatch.idleWaiters?.delete(whenIdle);
    entry.settingsRestartQueued = false;
    if (entry.live === previous && !isTeamMember(core, entry.summary.id) && !entry.goingOffline && !entry.summary.archived && !entry.summary.nativeGone) {
      void core.lifecycle.ensureLive(entry, false, true).catch(err => core.log.warn("settings restart failed", { sessionId, err: String(err) }));
    }
  };
  (entry.dispatch.idleWaiters ??= new Set()).add(whenIdle);
}

export async function mcpReconnect(core: SessionCore, sessionId: string, name: string) {
  const live = await core.lifecycle.ensureLive(core.entry(sessionId));
  if (!live.configuration?.mcpReconnect) throw new RpcError(ErrorCode.InvalidRequest, "This agent cannot reconnect MCP servers.");
  await live.configuration.mcpReconnect(name);
}

export function registerSessionConfig(router: Router, sm: SessionCore) {
  registerMemory(router, sm);
  const ok = { ok: true as const };
  const filesFor = async (id: string) => {
    const { harness, cwd, home } = instructionContext(sm, id);
    const adapter = registry.harness(sm, harness);
    if (!adapter.instructionFiles) throw new Error("Instruction files are unavailable.");
    return adapter.instructionFiles(cwd, home, await instructionSources(sm, id).catch(() => undefined));
  };
  router
    .handle("session.updateSettings", ({ sessionId, patch }) => updateSettings(sm, sessionId, patch))
    .handle("instructions.list", ({ sessionId }) => filesFor(sessionId))
    .handle("instructions.read", async ({ sessionId, id }) => readInstruction(await filesFor(sessionId), id))
    .handle("instructions.save", async ({ sessionId, id, text, version }) =>
      saveInstruction(await filesFor(sessionId), id, { text, version }))
    .handle("session.memory", ({ sessionId, action }) => memory(sm, sessionId, action))
    .handle("session.reloadOutputStyles", ({ sessionId }) => reloadOutputStyles(sm, sessionId))
    .handle("session.mcpStatus", ({ sessionId }) => mcpStatus(sm, sessionId))
    .handle("session.mcpToggle", async ({ sessionId, name, enabled }) => (await mcpToggle(sm, sessionId, name, enabled), ok))
    .handle("session.restartForSettings", async ({ sessionId }) => (await restartForSettings(sm, sessionId), ok))
    .handle("session.mcpReconnect", async ({ sessionId, name }) => (await mcpReconnect(sm, sessionId, name), ok));
}
