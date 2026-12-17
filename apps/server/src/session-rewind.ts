import { turnCwd, isTeamMember } from "./session-membership.ts";
import { invalidateDocumentUsage, sendSnapshot } from "./session-transcript.ts";
import { promptActionsAllowed } from "@terret/acf-agent";
import { existsSync } from "node:fs";
import { repoInfo } from "@terret/git";
import { BusyError, type HarnessSession } from "@terret/harness-api";
import {
  CHATS_PROJECT_ID,
  ErrorCode,
  RpcError,
  type FileStat,
  type RewindChoices,
  type RewindFileSource,
  type RewindResult,
} from "@terret/protocol";
import { rewindCheckpointRange } from "./restore-checkpoint.ts";
import { checkConversationPoint, nativeRewindAllowsFallback, rewindTurnFiles, turnOrder } from "./session-history.ts";
import type { Entry, SessionCore } from "./session-core.ts";
import * as registry from "./harness-registry.ts";

import { withHistoryAction } from "./session-lifecycle.ts";

function usesNativeFileRewind(core: SessionCore, entry: Entry) {
  const { projectId, worktree, nativeId, harness } = entry.summary;
  return projectId !== CHATS_PROJECT_ID && !(worktree && nativeId && core.repos.native.location(harness, nativeId)) &&
    !!registry.harness(core, harness).capabilities.rewindFiles;
}

export async function rewindFilesAvailability(core: SessionCore, sessionId: string, turnId: string): Promise<RewindFileSource | null> {
  const entry = core.entry(sessionId);
  if (isTeamMember(core, entry.summary.id) || entry.summary.projectId === CHATS_PROJECT_ID) return null;
  core.requireNativeHistory(sessionId);
  const cwd = turnCwd(core, entry, turnId);
  if (usesNativeFileRewind(core, entry)) {
    if (core.isBusy(entry, "turn") || entry.goingOffline || entry.historyAction || !entry.summary.nativeId) return null;
    try {
      const live = await core.lifecycle.ensureLive(entry);
      const preview = await live.rewindFiles?.(turnId, true);
      if (preview?.canRewind) return "native";
      if (!nativeRewindAllowsFallback(preview)) return null;
    } catch (err) {
      core.log.warn("could not check native file rewind", { sessionId, turnId, err: String(err) });
      return null;
    }
  }
  try {
    const range = rewindCheckpointRange(core.repos, cwd, sessionId, turnId, turnOrder(core.view(entry).items));
    if (!existsSync(cwd) || range.checkoutBranch && (await repoInfo(cwd))?.branch !== range.checkoutBranch) return null;
    return "checkpoint";
  } catch (err) {
    core.log.warn("could not check file checkpoint", { sessionId, turnId, err: String(err) });
    return null;
  }
}

export async function rewind(core: SessionCore, sessionId: string, turnId: string, choices: RewindChoices, promptId?: string, fileSource?: RewindFileSource): Promise<RewindResult> {
  core.requireNativeHistory(sessionId);
  const entry = core.entry(sessionId);
  return withHistoryAction(core, entry, "rewind", () => rewindTo(core, entry, turnId, choices, promptId, fileSource));
}

/** While a rewind is choosing a checkpoint or reopening the CLI, queued prompts must stay in the lane. */

async function rewindTo(core: SessionCore, entry: Entry, turnId: string, choices: RewindChoices, promptId?: string, fileSource?: RewindFileSource): Promise<RewindResult> {
  const sessionId = entry.summary.id;
  const member = isTeamMember(core, sessionId);
  const chat = entry.summary.projectId === CHATS_PROJECT_ID;
  const nativeFiles = usesNativeFileRewind(core, entry) && fileSource !== "checkpoint";
  const { conversation, files } = choices;
  if (!conversation && !files) throw new RpcError(ErrorCode.InvalidParams, "Choose the conversation, files, or both");
  if (member && files) throw new RpcError(ErrorCode.InvalidRequest, "Use the turn's checkpoint to restore shared files");
  if (chat && files) throw new RpcError(ErrorCode.InvalidRequest, "File checkpoints need a project folder");
  if (files && fileSource === "native" && !nativeFiles) throw new RpcError(ErrorCode.Conflict, "File restore availability changed. Reopen Rewind.");
  if (conversation) {
    checkConversationPoint(core, entry, turnId);
    const view = core.view(entry);
    const steps = view.items.filter(i => i.turnId === turnId);
    const prompt = steps.find(i => i.kind === "user_message" && (!member || !promptId || i.id === promptId));
    // An interrupted solo turn can have a checkpoint before its first transcript row.
    const emptyTurn = !member && !promptId && !steps.length && view.turnCompletions?.[turnId]?.outcome === "interrupted";
    if (!emptyTurn && (prompt?.kind !== "user_message" || !promptActionsAllowed(prompt) || (promptId && prompt.id !== promptId))) {
      throw new RpcError(ErrorCode.InvalidParams, "That message is no longer a rewind point");
    }
  }
  core.lifecycle.requireIdle(entry, "rewinding");
  const live = conversation || nativeFiles ? await core.lifecycle.ensureLive(entry) : undefined;
  if (files && fileSource === "native" && !live?.rewindFiles) throw new RpcError(ErrorCode.Conflict, "File restore availability changed. Reopen Rewind.");
  const result: RewindResult = { ok: true, conversation: false };
  if (files) {
    await core.checkpoints.settled(sessionId);
    if (core.isBusy(entry, "turn")) throw new BusyError();
    result.files = await rewindTurnFiles(core.repos, core.checkpoints, turnCwd(core, entry, turnId), sessionId, turnId,
      turnOrder(core.view(entry).items), nativeFiles ? live : undefined, fileSource !== "native", () => core.lifecycle.requireIdle(entry, "restoring files"));
  }
  if (conversation && live) {
    try {
      result.conversationError = await rewindConversation(core, entry, live, turnId);
      result.conversation = true;
    } catch (err) {
      if (!files) throw err;
      result.conversationError = err instanceof Error ? err.message : String(err);
    }
  }
  return result;
}

async function rewindConversation(core: SessionCore, entry: Entry, live: HarnessSession, turnId: string): Promise<string | undefined> {
  const sessionId = entry.summary.id;
  if (!live.rewind) throw new RpcError(ErrorCode.InvalidRequest, "This harness can't rewind");
  const view = core.view(entry);
  const dropped = await core.checkpoints.rewoundTurns(sessionId, turnId, turnOrder(view.items));
  await live.rewind(turnId, view.items.filter(i => i.kind === "user_message"), dropped);
  core.repos.queue.discardContinuations(sessionId, dropped);
  core.fabric?.discard(sessionId, dropped);
  try {
    await core.checkpoints.discard(sessionId, entry.summary.cwd, dropped);
  } catch (err) {
    return `Could not remove the discarded checkpoints. ${err instanceof Error ? err.message : String(err)}`;
  } finally {
    // The harness has already rewound, even if git cleanup needs a retry.
    core.repos.items.deleteTurns(sessionId, dropped);
    for (const turn of dropped) (entry.transcript.rewoundTurns ??= new Set()).add(turn);
    const current = core.view(entry);
    const turnChanges = core.repos.checkpoints.listTurnFiles(sessionId) as Record<string, FileStat[]>;
    const turnCompletions = current.turnCompletions && { ...current.turnCompletions };
    for (const id of dropped) if (turnCompletions) delete turnCompletions[id];
    invalidateDocumentUsage(entry);
    entry.view = { ...current, children: current.children.filter(c => !c.rootTurnId || !dropped.includes(c.rootTurnId)), items: current.items.filter((i) => !i.turnId || !dropped.includes(i.turnId)), turnChanges, turnCompletions };
    sendSnapshot(core, entry, current);
  }
}

/** Imported transcripts may contain only the original delegation tool rows. */
