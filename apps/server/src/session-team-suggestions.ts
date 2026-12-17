import { randomUUID } from "node:crypto";
import { CHATS_PROJECT_ID, ErrorCode, RpcError, type ProposeTeamParams, type TeamSuggestionItem } from "@terret/protocol";
import type { Entry, SessionCore } from "./session-core.ts";
import { isTeamMember } from "./session-membership.ts";
import * as registry from "./harness-registry.ts";

export function requireTeamSuggestion(core: SessionCore, sessionId: string, id: string): TeamSuggestionItem {
  const item = suggestion(core, sessionId, id);
  if (item.state !== "open") throw new RpcError(ErrorCode.Conflict, "This team suggestion is no longer open for review");
  return item;
}

function suggestion(core: SessionCore, sessionId: string, id: string): TeamSuggestionItem {
  const item = core.view(core.entry(sessionId)).items.find(i => i.id === id);
  if (item?.kind !== "team_suggestion" || item.state === "dismissed" || item.state === "created") {
    throw new RpcError(ErrorCode.Conflict, "This team suggestion is no longer open");
  }
  return item;
}

export function acceptTeamSuggestion(core: SessionCore, sessionId: string, id: string) {
  const item = suggestion(core, sessionId, id);
  if (item.state === "offered") settleTeamSuggestion(core, sessionId, item, "open");
  return { ok: true as const };
}

export function dismissTeamSuggestion(core: SessionCore, sessionId: string, id: string): void {
  const item = suggestion(core, sessionId, id);
  core.repos.transaction(() => {
    core.repos.sessions.dismissTeamSuggestion(sessionId, Date.now());
    settleTeamSuggestion(core, sessionId, item, "dismissed");
  });
}

export function settleTeamSuggestion(core: SessionCore, sessionId: string, item: TeamSuggestionItem, state: "open" | "dismissed" | "created"): void {
  core.apply(core.entry(sessionId), { type: "item.updated", item: { ...item, state } });
}

export function teamProposalFor(core: SessionCore, id: string) {
  const entry = core.entries.get(id);
  if (!core.teamsEnabled() || !entry || entry.summary.delegatedBy || isTeamMember(core, id) || entry.summary.projectId === CHATS_PROJECT_ID ||
      !core.harnesses.get(entry.summary.harness)?.capabilities.teamSuggestions) return;
  return (args: ProposeTeamParams) => proposeTeam(core, entry, args);
}

export function proposeTeam(core: SessionCore, entry: Entry, args: ProposeTeamParams) {
  const { id, harness, archived } = entry.summary;
  const fail = (message: string) => ({ isError: true, content: message });
  if (core.entries.get(id) !== entry || archived || entry.goingOffline || isTeamMember(core, id) || !core.teamsEnabled()) {
    return fail("Team suggestions are unavailable in this chat.");
  }
  const { activeTurnId, items } = core.view(entry);
  const dismissedAt = core.repos.sessions.teamSuggestionDismissedAt(id);
  if (!activeTurnId) return fail("A team can only be offered during a turn.");
  if (dismissedAt !== null) {
    const prompt = items.findLast(item => item.kind === "user_message");
    const receipt = entry.suggestionPrompt;
    if (prompt?.turnId !== activeTurnId || !receipt || receipt.id !== prompt.id || receipt.at <= dismissedAt) {
      return fail("The user dismissed a team suggestion in this chat.");
    }
  }
  if (items.some(item => item.kind === "team_suggestion" &&
      (item.state === "offered" || item.state === "open" || item.turnId === activeTurnId))) {
    return fail("A suggestion has already been shown.");
  }
  if (args.agents.some(agent => !core.harnesses.has(agent.harness))) {
    return fail("A suggested CLI is unavailable.");
  }
  const now = Date.now();
  core.apply(entry, { type: "item.completed", item: {
    ...args, id: randomUUID(), turnId: activeTurnId, kind: "team_suggestion", agent: registry.harness(core, harness).displayName,
    status: "completed", state: "offered", startedAt: now, completedAt: now,
  } });
  return { isError: false, content: "The team offer is in the chat." };
}
