import { browserRules } from "./browser-guide.ts";
import { memoryInstructions } from "./memory-tools.ts";
import { isTeamMember, taskFolder, turnCwd } from "./session-membership.ts";
import { dirname } from "node:path";
import { storeInputAttachments } from "@terret/store";
import * as transcriptEvents from "./session-transcript.ts";
import { noticeItem } from "./notice-item.ts";
import { sessionDocumentCopies } from "./document-copies.ts";
import type { Harness, HarnessSession, NativeHistory, NativeHistoryRequest, SessionConfig } from "@terret/harness-api";
import { CHATS_PROJECT_ID, PROPOSE_TEAM, ErrorCode, RpcError, defaultTeamPermission, toTeamPermission, SessionSettings, type SessionView } from "@terret/protocol";
import { catchUpNoticeId, saveCatchUp } from "./history-catchup.ts";
import { recordEdit } from "./fabric/attribution.ts";
import { CORE_PREAMBLE, currentRules, withCoreText } from "./fabric/core-text.ts";
import { TERRET_SERVER_NAME } from "./session-mcp.ts";
import { TEAM_SUGGESTION_DISMISSED, TEAM_SUGGESTION_RULE } from "./fabric/team-suggestion.ts";
import { delegationRules } from "./delegation-guide.ts";
import type { Entry, SessionCore } from "./session-core.ts";
import * as sessionTeam from "./session-team.ts";
import * as registry from "./harness-registry.ts";

export function withoutTeamPlan(harness: Harness, settings: SessionSettings): SessionSettings {
  const nativePlan = settings.mode === harness.planPermission;
  if (!settings.planMode && !nativePlan) return settings;
  return harness.normalizePermission?.(settings, { planMode: false }, true)
    ?? { ...settings, planMode: false, mode: nativePlan ? harness.defaultPermission : settings.mode };
}

function snapshotLaunch(core: SessionCore, entry: Entry) {
  const { id, harness } = entry.summary;
  const member = isTeamMember(core, id);
  const adapter = registry.harness(core, harness);
  const integrations = core.integrationSettings();
  const enabled = integrations.enabled && (!adapter.supportsHttpTools || entry.launched.httpTools === true);
  const snapshot: Entry["launched"] = { httpTools: entry.launched.httpTools, integrations: enabled,
    team: enabled && integrations.agentTeams && member, tools: false };
  entry.launched = snapshot;
  entry.joining = false;
  if (!enabled) core.toolServers.revoke?.(id);
  const servers = enabled ? core.toolServers.forSession(id, harness) : [];
  snapshot.tools = servers.some(s => s.name === TERRET_SERVER_NAME &&
    s.kind === (adapter.toolTransport === "http" ? "http" : "sdk"));
  if (member) sessionTeam.membershipChanged(core, entry);
  snapshot.folder = snapshot.team ? taskFolder(core, entry) : undefined;
  const choices = member ? {} : core.repos.sessionSettings.mcpChoices(id);
  for (const [name, enabled] of Object.entries(choices)) {
    if (name === TERRET_SERVER_NAME || servers.some(s => s.name === name) || adapter.mcpOverrides === "disable" && enabled) {
      delete choices[name];
      core.repos.sessionSettings.setMcpChoice(id, name, null);
    }
  }
  const launched = new Map(Object.entries(choices));
  snapshot.mcp = launched;
  return { adapter, member, snapshot, servers, choices, launched, enabled };
}

export function configFor(core: SessionCore, entry: Entry): SessionConfig {
  const { id, cwd, harness } = entry.summary;
  const { adapter, member, snapshot, servers, choices, launched, enabled } = snapshotLaunch(core, entry);
  const settings = member ? withoutTeamPlan(adapter, entry.summary.settings) : entry.summary.settings;
  const tools = servers.find(s => s.name === TERRET_SERVER_NAME)?.preapprovedTools;
  const suggestTeam = tools?.includes(PROPOSE_TEAM);
  const delegate = tools?.includes("delegate_task");
  const browser = tools?.includes("browser_tabs") ? [browserRules] : [];
  const soloRules = () => [
    ...browser,
    ...(suggestTeam ? [core.repos.sessions.teamSuggestionDismissedAt(id) === null
      ? TEAM_SUGGESTION_RULE : `${TEAM_SUGGESTION_RULE}\n\n${TEAM_SUGGESTION_DISMISSED}`] : []),
    ...(delegate ? [delegationRules] : []),
  ].join("\n\n");
  const teamRules = snapshot.team && snapshot.tools ? core.fabric?.instructions(id) : undefined;
  const memory = () => snapshot.tools && core.toolServers.sharedTools ? memoryInstructions(core, id, Math.min(3000,
    (adapter.developerInstructionsMaxBytes ?? 16000) - Buffer.byteLength([CORE_PREAMBLE, soloRules()].join("\n\n")) - 4)) : "";
  const soloInstructions = !snapshot.team && (soloRules() || memory())
    ? () => [soloRules(), memory()].filter(Boolean).join("\n\n") : undefined;
  const instructions = () => {
    if (!teamRules) return;
    const current = memory();
    return [...teamRules, ...browser, ...(current ? [current] : [])];
  };
  const config: SessionConfig = {
    role: snapshot.team ? "teamMember" : member ? "inactiveTeamMember" : "solo",
    ...(soloInstructions && { soloInstructions }),
    ...(launched.size && { mcpChoices: choices }),
    ...(launched.size && adapter.mcpOverrides === "toggle" && { onMcpConfigRead: defaults => {
      for (const name of launched.keys()) {
        if (defaults?.has(name)) continue;
        launched.delete(name);
        if (defaults) core.repos.sessionSettings.setMcpChoice(id, name, null);
      }
    } }),
    ...(!member && {
      transcriptCwd: settings.transcriptCwd,
      ...(settings.extraRoots && { folders: { cwd, extraRoots: settings.extraRoots } }),
    }),
    autoTitle: core.autoTitle, cwd, model: settings.model, effort: settings.effort, mode: snapshot.team ? toTeamPermission(settings.mode, adapter.teamPermissions) ?? defaultTeamPermission : settings.mode,
    ...(adapter.updateDormantEffort && { effortState: {
      read: () => core.repos.sessionSettings.effortState(id),
      save: (state, settings) => core.repos.transaction(() => {
        core.repos.sessionSettings.saveEffortState(id, state);
        if (settings) core.repos.sessions.updateSession(id, { settings });
      }),
    } }),
    ...(entry.summary.projectId === CHATS_PROJECT_ID && { chat: true }),
    documents: { copies: sessionDocumentCopies(core.repos, id), usage: () => transcriptEvents.savedDocumentUsage(core, entry) },
    planMode: settings.planMode,
    options: settings,
    taskFolder: snapshot.folder,
    ...(adapter.workspaceGrant === "turn" && (snapshot.team || core.repos.sessionSettings.hadTaskGrant(id)) && { taskWorkspace: {
      current: () => {
        const folder = taskFolder(core, entry);
        snapshot.folder = folder;
        if (!folder && !core.repos.sessionSettings.hadTaskGrant(id)) return;
        // Write before the RPC. A crash after the CLI accepts the grant must still reset it on resume.
        if (folder) core.repos.sessionSettings.setTaskGrant(id, true);
        const { cwd, settings, projectId } = entry.summary;
        if (!isTeamMember(core, id)) return [cwd, ...settings.extraRoots ?? []];
        const project = core.repos.projects.getProject(projectId)!.path;
        return folder ? [project, folder] : [project];
      },
      applied: roots => {
        if (!isTeamMember(core, id) || roots.length === 1) core.repos.sessionSettings.setTaskGrant(id, false);
      },
    } }),
    ...(snapshot.team && { get teamInstructions() { return instructions(); }, recordSubagentEdit: (turnId, itemId, changes, at) =>
      recordEdit(core.repos, turnCwd(core, entry, turnId), id, turnId, itemId, changes, at, cwd) }),
    ...(servers.length > 0 && { toolServers: servers }),
    instructionState: {
      enabled: enabled,
      core: () => core.integrationsEnabled() ? CORE_PREAMBLE : undefined,
      rules: () => currentRules(core.repos, id, instructions(), enabled, soloInstructions),
      source: () => entry.coreTextSource,
      saveSource: source => setCoreTextSource(core, entry, source),
      read: nativeId => core.repos.sessionSettings.rulebook(id, nativeId),
      save: (nativeId, version, turnId, prompt) => core.repos.sessionSettings.saveRulebook(id, nativeId, version, turnId, prompt),
      invalidate: (nativeId, dropped) => core.repos.sessionSettings.invalidateRulebook(id, nativeId, dropped),
    },
    onRestart: async resumeId => {
      if (adapter.supportsHttpTools) {
        core.toolServers.revoke?.(id);
        entry.launched.httpTools = await adapter.supportsHttpTools(cwd);
        if (core.harnesses.get(harness) !== adapter) throw new RpcError(ErrorCode.Conflict, "The agent configuration changed.");
      }
      return resumeId ? configForResume(core, entry, resumeId) : configFor(core, entry);
    },
  };
  return enabled && !teamRules ? withCoreText(config, adapter) : config;
}

export async function readCatchUp(core: SessionCore, entry: Entry, nativeId: string, options?: Pick<NativeHistoryRequest, "includeCompletions" | "pendingTurnIds" | "pendingPrompts">): Promise<NativeHistory | null | undefined> {
  const { id, harness, cwd } = entry.summary;
  const adapter = core.harnesses.get(harness);
  if (!adapter?.history?.read) return;
  const resumeFrom = core.view(entry).items;
  try {
    const history = await adapter.history?.read?.({ nativeId, cwd: entry.summary.settings.transcriptCwd ?? cwd, resumeFrom,
      ...options });
    const dataDir = dirname(core.chatsDir);
    return history && { ...history, items: history.items.map(item => item.kind === "user_message"
      ? { ...item, input: storeInputAttachments(dataDir, item.input) } : item) };
  } catch (err) {
    core.log.warn("could not catch up native history", { sessionId: id, harness, nativeId, err: String(err) });
    return null;
  }
}

export function applyCatchUp(core: SessionCore, entry: Entry, nativeId: string, history: NativeHistory | null | undefined) {
  const noticeId = catchUpNoticeId(nativeId), view = core.view(entry);
  if (history === null && !view.items.some(item => item.id === noticeId)) {
    const item = noticeItem("Messages added in the terminal may be missing until you open this conversation again.", "info", { id: noticeId });
    core.apply(entry, { type: "item.completed", item });
  } else if (history) {
    const team = isTeamMember(core, entry.summary.id);
    const recoveredTurns = new Set<string>();
    const completions: [string, NonNullable<SessionView["turnCompletions"]>[string]][] = [];
    for (const [turnId, native] of Object.entries(history.turnCompletions ?? {})) {
      const previous = view.turnCompletions?.[turnId];
      if (!team && native.outcome === "completed" && previous?.outcome !== "completed") recoveredTurns.add(turnId);
      const durationMs = native.durationMs ?? (previous?.outcome === native.outcome ? previous.durationMs : null);
      if (previous?.outcome === native.outcome && previous.durationMs === durationMs) continue;
      completions.push([turnId, { ...previous, outcome: native.outcome, durationMs }]);
    }
    const items = history.items.length ? saveCatchUp(core.repos, entry.summary.id, noticeId, view.items,
      team ? history.items.filter(i => i.kind !== "question") : history.items, recoveredTurns) : undefined;
    if (items || completions.length) {
      if (completions.length) core.repos.transaction(() => {
        for (const [turnId, completion] of completions) core.repos.items.saveTurnCompletion(entry.summary.id, turnId, completion);
      });
      const turnCompletions = completions.length ? { ...view.turnCompletions, ...Object.fromEntries(completions) } : view.turnCompletions;
      if (items) transcriptEvents.invalidateDocumentUsage(entry);
      entry.view = { ...view, items: items ?? view.items, turnCompletions };
      transcriptEvents.sendSnapshot(core, entry);
    }
  }
}

export async function configForResume(core: SessionCore, entry: Entry, nativeId: string, folders?: SessionConfig["folders"]): Promise<SessionConfig> {
  const live = entry.live;
  const adapter = registry.harness(core, entry.summary.harness);
  const negotiated = entry.view?.catalog?.availability?.nativeResume ??
    (adapter.capabilities.dynamicConfiguration ? (await adapter.catalog(entry.summary.cwd)).availability?.nativeResume : undefined);
  if ((negotiated ?? adapter.capabilities.nativeResume) === false)
    throw new RpcError(ErrorCode.Conflict, "This agent cannot resume the conversation. You can read it or start a new chat.");
  const history = await readCatchUp(core, entry, nativeId);
  if (entry.goingOffline !== (folders ? "workspace" : undefined) || (live && entry.live !== live)) throw new RpcError(ErrorCode.Conflict, "The session is closing");
  core.requireNativeHistory(entry.summary.id);
  if (entry.summary.nativeId !== nativeId) throw new RpcError(ErrorCode.Conflict, "The native conversation changed while resuming");
  const saved = core.view(entry);
  applyCatchUp(core, entry, nativeId, history);
  const config = { ...configFor(core, entry), ...(folders && { cwd: folders.cwd, folders }) };
  const ownChildren = saved.children.filter(child => child.ownerNativeId === nativeId);
  if (ownChildren.length) config.savedChildren = ownChildren;
  if (!core.repos.items.hasAgentReply(entry.summary.id)) config.mayStartFresh = true;
  return { ...config, ...adapter.prepareResume?.(config, { previousCwd: entry.summary.cwd, workspaceChanged: !!folders,
    previousItems: saved.items, history, costBaseline: saved.usage?.costBaseline }) };
}

function setCoreTextSource(core: SessionCore, entry: Entry, source: string | null): void {
  if (entry.coreTextSource === source) return;
  core.repos.sessions.updateSession(entry.summary.id, { coreTextSource: source });
  entry.coreTextSource = source;
}

export async function confirmedPermission(live: HarnessSession) {
  const permission = live.readPermission ? await live.readPermission() : live.settings().permissionReport;
  if (permission?.note || (live.readPermission || permission) && !permission?.mode) {
    throw new Error(permission?.note ?? "The CLI did not confirm its active permissions.");
  }
  return permission;
}

/** A rejected resume can write its requested roots before reporting failure. */
export function preserveResumeRoots(core: SessionCore, sessionId: string, harness: string, settings: SessionSettings, extraRoots: string[]) {
  const restored = registry.harness(core, harness).recoverResumeSettings?.(settings, extraRoots) ?? settings;
  if (restored !== settings) core.repos.sessions.updateSession(sessionId, { settings: restored });
  return restored;
}
