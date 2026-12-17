import type { Presence, SessionEvent } from "@terret/protocol";
import { derivePresence } from "./fabric/presence.ts";
import { requestCount, sessionStatus, type Entry } from "./session-entry.ts";
import type { SessionCore } from "./session-core.ts";

export function taskFolder(core: Pick<SessionCore, "teamsEnabled" | "repos" | "fabric">, entry: Entry) {
  return core.teamsEnabled() && activeTeam(core, entry) ? core.fabric?.activeFolder(entry.summary.id) : undefined;
}

export function turnCwd(core: Pick<SessionCore, "fabric" | "repos">, entry: Entry, turn: string | null) {
  const id = entry.summary.id;
  return (turn && (core.fabric?.folderTurns.cwd(id, turn) ?? core.repos.checkpoints.getCheckpoint(id, turn)?.cwd)) || entry.launched.folder || entry.summary.cwd;
}

export function teamMember(core: Pick<SessionCore, "repos">, sessionId: string) {
  return core.repos.teams.getTeamMember(sessionId);
}

export function isTeamMember(core: Pick<SessionCore, "repos">, sessionId: string): boolean {
  return !!teamMember(core, sessionId);
}

export function activeTeam(core: Pick<SessionCore, "teamsEnabled" | "repos">, entry: Entry) {
  return integrationsFor(core, entry) ? teamMember(core, entry.summary.id) : undefined;
}

export function integrationsFor(core: Pick<SessionCore, "teamsEnabled">, entry: Entry): boolean {
  if (entry.joining) return core.teamsEnabled();
  if (entry.starting || (entry.live && !entry.live.needsRestart)) return !!entry.launched.team;
  return core.teamsEnabled();
}

export function usesQueue(core: SessionCore, entry: Entry, fabricWake = false): boolean {
  const id = entry.summary.id;
  if (!isTeamMember(core, id)) return false;
  // An explicit fabric wake can upgrade an off-launched chat after integrations were enabled.
  return integrationsFor(core, entry) || (core.teamsEnabled() && (fabricWake || core.repos.queue.hasQueuedFabric(id)));
}

export function confirmedTeamTurn(core: SessionCore, id: string, event: Extract<SessionEvent, { type: "turn.completed" }>): boolean {
  return (event.kind === "fabric" || event.kind === "other") && !!event.echoed?.length &&
    event.echoed.every(messageId => core.repos.queue.inputReceipt(id, messageId)?.origin === "fabric");
}

export function presence(core: SessionCore, entry: Entry): Presence {
  const summary = entry.summary;
  return derivePresence({
    status: sessionStatus(entry), pendingRequests: requestCount(entry), archived: summary.archived || !!entry.goingOffline,
    harnessAvailable: core.harnesses.has(summary.harness) && !core.probes.missing.has(summary.harness),
    // Stay blocked until the timer commits either the automatic release or the manual hold.
    held: activeTeam(core, entry)?.held ?? false, compacting: !!entry.transcript.compactions?.size, rateLimitResetAt: summary.rateLimitResetAt === 0 ? 0 : null,
  }, Date.now());
}
