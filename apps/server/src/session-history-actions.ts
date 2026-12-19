import { relativePath } from "@terret/platform";
import { isTeamMember } from "./session-membership.ts";
import type { Router } from "./router.ts";
import * as rewind from "./session-rewind.ts";
import { newSessionRow } from "./session-row.ts";
import { randomUUID } from "node:crypto";
import type { ForkHandle, PersistenceHandle } from "@terret/harness-api";
import {
  CHATS_PROJECT_ID,
  ErrorCode,
  RpcError,
  type ForkPoint,
  type SessionSummary,
  type SessionView,
} from "@terret/protocol";
import { checkConversationPoint, forkChildren, forkHistory, turnOrder } from "./session-history.ts";
import { DEFAULT_TITLE } from "./session-title.ts";
import type { Entry, SessionCore } from "./session-core.ts";
import * as projects from "./projects.ts";
import * as registry from "./harness-registry.ts";

import { childOwner } from "./session-children.ts";
import { withHistoryAction } from "./session-lifecycle.ts";

export function registerHistoryActions(router: Router, sm: SessionCore) {
  router
    .handle("session.fork", ({ sessionId, point, childId }) => fork(sm, sessionId, point, childId))
    .handle("session.rewindFilesAvailability", ({ sessionId, turnId }) => rewind.rewindFilesAvailability(sm, sessionId, turnId))
    .handle("session.rewind", ({ sessionId, turnId, choices, promptId, fileSource }) => rewind.rewind(sm, sessionId, turnId, choices, promptId, fileSource));
}

export async function fork(core: SessionCore, sessionId: string, point?: ForkPoint, childId?: string): Promise<SessionSummary> {
  const parent = core.entry(sessionId);
  core.requireNativeHistory(sessionId);
  return withHistoryAction(core, parent, "fork", () => forkFrom(core, parent, point, childId));
}

async function forkFrom(core: SessionCore, parent: Entry, point?: ForkPoint, childId?: string): Promise<SessionSummary> {
  const sessionId = parent.summary.id;
  const member = isTeamMember(core, sessionId);
  if (point && member) throw new RpcError(ErrorCode.InvalidRequest, "Team members can fork the full conversation");
  if (point) checkConversationPoint(core, parent, point.turnId);
  const { projectId, title } = parent.summary;
  // The parent can keep working while its native fork is in flight.
  const view = core.view(parent);
  const child = childId && view.children.find(c => c.id === childId);
  const owner = child ? childOwner(core, child) : parent;
  if (!owner || childId && (!child || !child.forkId || child.forkId === owner.summary.nativeId || point)) {
    throw new RpcError(ErrorCode.InvalidParams, "Choose a supported child thread to fork");
  }
  const { settings, harness, cwd } = owner.summary;
  const adapter = registry.harness(core, harness);
  const { items, fresh } = child ? { items: child.items.filter(i => i.status !== "in_progress"), fresh: false } : forkHistory(view, point);
  const source = child ? null : parent.coreTextSource;
  let handle: PersistenceHandle | undefined;
  let mapping: Pick<ForkHandle, "sourceItems" | "sourceTurns" | "omittedItems" | "omittedTurns"> = {};
  if (!fresh) {
    const live = await core.lifecycle.ensureLive(owner);
    if (!live.fork) throw new RpcError(ErrorCode.InvalidRequest, "This harness can't fork");
    const { sourceItems, sourceTurns, omittedItems, omittedTurns, ...nativeHandle } = await live.fork(point, items, child ? child.forkId : undefined);
    handle = nativeHandle;
    mapping = { sourceItems, sourceTurns, omittedItems, omittedTurns };
  }
  const id = randomUUID();
  const sharedWorktree = member ? null : owner.summary.worktree ?? owner.summary.sharedWorktree;
  let childCwd = sharedWorktree ? cwd : handle?.cwd ?? cwd;
  if (sharedWorktree && handle) handle.cwd = childCwd;
  if (projectId === CHATS_PROJECT_ID) {
    childCwd = projects.newChatFolder(core, id);
    if (handle) {
      await registry.harness(core, handle.harness).nativeLocation?.relocateFork?.(settings.transcriptCwd ?? cwd, childCwd, handle.nativeId);
      handle.cwd = childCwd;
    }
  } else projects.projectForSession(core, projectId);
  const kept = items.filter(item => item.kind !== "team_suggestion" && item.kind !== "memory_change" && !mapping.omittedItems?.has(item.id) &&
    !(item.turnId && mapping.omittedTurns?.has(item.turnId)));
  const turns = new Map(turnOrder(kept).map(id => [id, mapping.sourceTurns?.get(id) ?? id]));
  const now = Date.now();
  const row = newSessionRow({
    id,
    projectId,
    harness: handle?.harness ?? harness,
    nativeId: handle?.nativeId ?? null,
    coreTextSource: source ? turns.get(source) ?? null : null,
    cwd: childCwd,
    title: fresh ? DEFAULT_TITLE : `${point?.position === "before" ? "Edit" : "Fork"} of ${child ? child.agentNickname ?? child.title : title}`,
    settings: projectId === CHATS_PROJECT_ID ? { ...settings, transcriptCwd: undefined } : settings,
    ...(point && { autoResume: parent.summary.autoResume }),
    createdAt: now,
    updatedAt: now,
    // Shares the parent's folder but never owns (or removes) its worktree.
    sharedWorktree,
  });
  const children = !fresh && parent.summary.nativeId ? forkChildren(view.children, childId, kept, turns, mapping.sourceItems) : [];
  const copiedItems = kept.map(item => {
    const id = mapping.sourceItems?.get(item.id) ?? item.id;
    const turnId = item.turnId ? turns.get(item.turnId)! : null;
    // A fork never owns the source's pending request or queued delivery.
    const copy = item.kind === "question" && !["answered", "closed"].includes(item.delivery)
      ? { ...item, delivery: "closed" as const, requestId: undefined, queueId: undefined, detail: "This question belongs to the original conversation." } : item;
    return { ...copy, id, turnId };
  });
  const completions = new Map<string, NonNullable<SessionView["turnCompletions"]>[string]>();
  if (!child) for (const [oldTurn, turnId] of turns) {
    const completion = view.turnCompletions?.[oldTurn];
    if (completion) completions.set(turnId, completion);
  }
  saveFork(core.repos, row, { items: copiedItems, children, completions, sourceId: owner.summary.id,
    inheritMcp: !member, inheritEffort: !member && !!adapter.updateDormantEffort, inheritDocuments: !fresh });
  const entry = core.register(core.repos.sessions.getSession(row.id)!, null);
  try {
    const before = async () => {
      if (!child && !member && turns.size && !relativePath(cwd, row.cwd)) await core.checkpoints.inherit(sessionId, row.id, cwd, turns);
      core.publishSummary(entry);
    };
    await core.lifecycle.launch(entry, { handle, before: before() });
  } catch (err) {
    // Don't leave a half-made session in the sidebar.
    core.updateSummary(entry, { archived: true, status: "idle" }, false);
    throw err;
  }
  return core.publicSummary(entry);
}

type ForkCopy = {
  items: { id: string; turnId: string | null }[];
  children: SessionView["children"];
  completions: Map<string, NonNullable<SessionView["turnCompletions"]>[string]>;
  sourceId: string;
  inheritMcp: boolean;
  inheritEffort: boolean;
  inheritDocuments: boolean;
};

function saveFork(repos: SessionCore["repos"], row: ReturnType<typeof newSessionRow>, copy: ForkCopy) {
  repos.transaction(() => {
    repos.sessions.insertSession(row);
    if (copy.inheritMcp) for (const [name, enabled] of Object.entries(repos.sessionSettings.mcpChoices(copy.sourceId))) {
      repos.sessionSettings.setMcpChoice(row.id, name, enabled);
    }
    for (const child of copy.children) repos.items.saveChildHistory(row.id, child);
    if (copy.inheritEffort) repos.sessionSettings.inheritEffortState(copy.sourceId, row.id);
    if (copy.inheritDocuments) repos.sessions.inheritDocumentCopies(copy.sourceId, row.id);
    for (const item of copy.items) repos.items.upsertItem(row.id, item.id, item.turnId, item);
    for (const [turnId, completion] of copy.completions) repos.items.saveTurnCompletion(row.id, turnId, completion);
  });
}
