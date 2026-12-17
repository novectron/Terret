import { presence, activeTeam, usesQueue, isTeamMember } from "./session-membership.ts";
import { countRunningSubagents } from "./session-entry.ts";
import { BusyError, type Harness } from "@terret/harness-api";
import {
  CHATS_PROJECT_ID,
  ErrorCode,
  RpcError,
  type Presence,
  type SessionSummary,
} from "@terret/protocol";
import type { SessionRow } from "@terret/store";
import { resumeAfterLimit, scheduleLimitReset } from "./session-rate-limit.ts";
import { teamRequest } from "./fabric/team-request.ts";
import type { Entry, SessionCore } from "./session-core.ts";
import * as registry from "./harness-registry.ts";

export async function releaseTaskFolder(core: SessionCore, folder: string, review = false) {
  const entries = [...core.entries.values()].filter(entry => {
    const turn = entry.view?.activeTurnId;
    return entry.launched.folder === folder || !!turn && core.fabric?.folderTurns.cwd(entry.summary.id, turn) === folder;
  });
  if (entries.some(entry => entry.goingOffline || review && core.isBusy(entry, "turn"))) throw new BusyError();
  await core.lifecycle.whileGoingOffline(entries, async () => {
    for (const entry of entries) {
      if (core.isBusy(entry, "turn")) await entry.live?.interrupt();
      await core.lifecycle.closeLive(entry);
      entry.launched.folder = undefined;
      core.updateSummary(entry, { status: "idle" }, false);
    }
    await core.releaseFolder(folder);
  });
}

export function checkpointJoin(core: SessionCore, entry: Entry) {
  if (core.teamsEnabled() && !core.isBusy(entry, "turn")) {
    const { id, cwd } = entry.summary;
    return core.revisions.captureJoin(cwd, core.repos.teams.getTeamMember(id)!);
  }
}

export function registerTeamSession(core: SessionCore, row: SessionRow) {
  const entry = core.register(row, null);
  const checkpoint = checkpointJoin(core, entry);
  core.publishSummary(entry);
  return checkpoint;
}

export function memberPresence(core: SessionCore, id: string): Presence { return presence(core, core.entry(id)); }

/** Subagents end and report back, so they count as work in progress. Background commands may run for good, so they don't. */
export function memberBackground(core: SessionCore, id: string): boolean {
  return countRunningSubagents(core.entry(id).view) > 0;
}

export function memberActivity(core: SessionCore, id: string, projectFolder?: string, taskFolder?: string) {
  const entry = core.entry(id);
  const view = entry.view;
  const requests = (view?.requests ?? []).map(r => teamRequest(r, entry.summary.cwd, projectFolder, taskFolder));
  let activity: string | undefined;
  if (requests.length) activity = "Waiting for your input";
  else if (entry.transcript.compactions?.size) activity = "Compacting";
  else if (entry.summary.rateLimitResetAt !== 0) activity = "Rate limited";
  else if (activeTeam(core, entry) && presence(core, entry) === "working" && view?.activeTurnId) {
    const tool = view.items.findLast(i => i.turnId === view.activeTurnId && i.status === "in_progress" && i.kind === "tool");
    if (tool?.kind === "tool") activity = tool.title || tool.name;
    else if (view.activeTurnKind === "fabric") activity = "Working on a team message";
    else if (view.activeTurnKind === "private") activity = "In a private turn";
  }
  return { activity, requests };
}

export async function checkMember(core: SessionCore, projectId: string, teamId: string, harness: Harness): Promise<void> {
  if (core.repos.teams.getTeam(teamId)?.projectId !== projectId) throw new RpcError(ErrorCode.InvalidParams, "The team must belong to this project");
  await checkTeamHarness(core, harness);
}

export async function checkTeamHarness(core: SessionCore, harness: Harness): Promise<void> {
  const { team } = await registry.probeHarness(core, harness.id);
  if (!team.capable) throw new RpcError(ErrorCode.Conflict, team.reason ?? `${harness.displayName} does not support teams`);
}

export async function prepareTeamJoin(core: SessionCore, sessionId: string): Promise<SessionSummary> {
  const entry = core.entry(sessionId);
  if (entry.summary.projectId === CHATS_PROJECT_ID) throw new RpcError(ErrorCode.InvalidParams, "Teams need a project folder");
  if (entry.summary.delegatedBy)
    throw new RpcError(ErrorCode.Conflict, "Use a separate chat to start or join a team.");
  if (entry.summary.settings.mode === "custom") throw new Error("Choose a supported team permission mode before joining.");
  await checkTeamHarness(core, registry.harness(core, entry.summary.harness));
  await core.retention.pending;
  return core.publicSummary(entry);
}

/** The caller owns the roster transaction and activates the live session after commit. */
export function insertTeamMember(core: SessionCore, sessionId: string, teamId: string, displayName: string): void {
  const entry = core.entry(sessionId);
  core.requireNativeHistory(sessionId);
  if (entry.historyAction) throw new RpcError(ErrorCode.Conflict, "Wait for the history change to finish");
  if (entry.goingOffline) throw new RpcError(ErrorCode.Conflict, "The session is closing");
  if (isTeamMember(core, sessionId)) throw new RpcError(ErrorCode.Conflict, "The session is already a team member");
  if (core.repos.teams.getTeam(teamId)?.projectId !== entry.summary.projectId) throw new RpcError(ErrorCode.InvalidParams, "The team must belong to this project");
  core.repos.teams.insertTeamMember({ sessionId, teamId, displayName, joinedAt: Date.now(), held: entry.summary.limitResumeAt !== null });
  if (entry.summary.limitResumeAt !== null) core.repos.teams.holdAfterLimit(sessionId, entry.summary.limitResumeAt);
  core.fabric?.join(teamId, sessionId, displayName);
  core.fabric?.inheritLimit(sessionId);
}

export function activateTeamMember(core: SessionCore, sessionId: string) {
  const entry = core.entry(sessionId);
  const checkpoint = checkpointJoin(core, entry);
  const row = core.repos.sessions.getSession(sessionId)!;
  core.updateSummary(entry, { autoResume: row.autoResume, rateLimitResetAt: row.rateLimitResetAt, limitResumeAt: row.limitResumeAt,
    deleteBlockedByTeam: true }, false, false);
  entry.joining = !!entry.launched.team || core.teamsEnabled();
  membershipChanged(core, entry);
  if (entry.summary.rateLimitResetAt !== 0) core.fabric?.rateLimit(sessionId, entry.summary.rateLimitResetAt);
  const active = entry.view?.activeTurnId;
  if (active && activeTeam(core, entry)) core.fabric?.observe(sessionId, { type: "turn.started", turnId: active, kind: "private" });
  return checkpoint;
}

export async function removeTeamMember(core: SessionCore, sessionId: string): Promise<void> {
  const entry = core.entry(sessionId);
  if (!isTeamMember(core, sessionId)) return;
  hold(core, sessionId);
  // Finish the current turn and any accepted private messages with their original owner.
  if (entry.starting) await entry.starting;
  while (usesQueue(core, entry) && !entry.summary.archived && !entry.goingOffline) {
    let wake!: () => void;
    const ended = new Promise<void>(resolve => { wake = resolve; });
    (entry.dispatch.idleWaiters ??= new Set()).add(wake);
    try {
      if (entry.summary.rateLimitResetAt !== 0 || entry.summary.limitResumeAt !== null) {
        if (!core.isBusy(entry)) break;
      } else if (!await core.turnQueue.drainBeforeRemoval(sessionId) && !core.isBusy(entry)) break;
      await ended;
    } finally {
      entry.dispatch.idleWaiters.delete(wake);
    }
  }
  core.repos.teams.removeTeamMember(sessionId, entry.summary.rateLimitResetAt !== 0 || entry.summary.limitResumeAt !== null, !usesQueue(core, entry));
  core.notifyAll("session.queue.changed", { sessionId });
  entry.joining = false;
  membershipChanged(core, entry);
  if (entry.live && entry.launched.team && !entry.goingOffline) await core.lifecycle.ensureLive(entry);
}

export function hold(core: SessionCore, sessionId: string): void {
  core.turnQueue.setHeld(sessionId, true);
}

export function resume(core: SessionCore, sessionId: string): void {
  const entry = core.entry(sessionId);
  if (activeTeam(core, entry) && entry.summary.limitResumeAt !== null) {
    resumeAfterLimit(core, sessionId, entry.summary.limitResumeAt);
    return;
  }
  core.turnQueue.setHeld(sessionId, false);
}

export function membershipChanged(core: SessionCore, entry: Entry): void {
  if (!core.refreshPresence(entry) && activeTeam(core, entry)) core.fabric?.memberChanged(entry.summary.id);
  core.publishSummary(entry);
  scheduleLimitReset(core, entry);
}
