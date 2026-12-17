import type { Harness } from "@terret/harness-api";
import { ErrorCode, RpcError, type SessionSnapshot } from "@terret/protocol";
import type { SessionCore } from "./session-core.ts";
import type { Router } from "./router.ts";
import type { UpdateCenter } from "./updates/center.ts";
import type { ComposerShell } from "./composer-shell.ts";
import { subscribe } from "./session-transcript.ts";
import { prepareOpen } from "./restart-recovery.ts";
import { draftFolder } from "./projects.ts";
import { cliResumeCommand } from "./cli-terminal.ts";
import { handoff, handoffPreview, discardHandoffBackup } from "./worktree-handoff.ts";
import { archive, deleteSession, worktreeRemoval, rename, hasReply, canDeleteNative } from "./session-removal.ts";
import { harness, probeHarness, listHarnesses, contextUsage, readUsageLimits } from "./harness-registry.ts";
import { create } from "./session-create.ts";
import { startWithGoal } from "./session-goals.ts";
import { send, steer, interrupt, compact } from "./session-input.ts";

export async function openSnapshot(core: SessionCore, clientId: string, sessionId: string): Promise<SessionSnapshot> {
  const subscribers = core.entry(sessionId).subscribers;
  const opening = Symbol();
  subscribers.set(clientId, opening);
  try {
    await prepareOpen(core, sessionId);
    if (subscribers.get(clientId) !== opening) throw new RpcError(ErrorCode.Conflict, "The subscription changed");
    return subscribe(core, clientId, sessionId);
  } finally {
    if (subscribers.get(clientId) === opening) subscribers.delete(clientId);
  }
}

export function registerSessionInput(router: Router, sm: SessionCore, shell: ComposerShell) {
  const ok = { ok: true as const };
  router
    .handle("session.subscribe", ({ sessionId }, ctx) => openSnapshot(sm, ctx.clientId, sessionId))
    .handle("session.acknowledgeStop", ({ sessionId }) => {
      const entry = sm.entry(sessionId);
      if (entry.summary.stopCause) sm.updateSummary(entry, { stopCause: undefined }, false);
      return ok;
    })
    .handle("session.startWithGoal", params => startWithGoal(sm, params, shell))
    .handle("session.create", ({ projectId, harness, draft, input, dispatchId, workspace, worktree }) => create(sm, projectId, harness, draft, { input, dispatchId, workspace, worktree }))
    .handle("session.send", ({ sessionId, input, mode, commandOutputIds, dispatchId }) =>
      shell.withContext(sessionId, input, commandOutputIds, parts => send(sm, sessionId, parts, mode, dispatchId)))
    .handle("session.queue.list", ({ sessionId }) => sm.turnQueue.listMessages(sessionId))
    .handle("session.queue.edit", ({ sessionId, id }) => sm.turnQueue.removeMessage(sessionId, id))
    .handle("session.queue.cancel", ({ sessionId, id }) => ({ status: sm.turnQueue.removeMessage(sessionId, id).status }))
    .handle("session.queue.sendNow", ({ sessionId, id }) => {
      sm.requireNativeHistory(sessionId);
      return sm.turnQueue.sendNow(sessionId, id);
    })
    .handle("session.steer", async ({ sessionId, input, commandOutputIds, dispatchId }) =>
      (await shell.withContext(sessionId, input, commandOutputIds, parts => steer(sm, sessionId, parts, dispatchId)), ok))
    .handle("session.interrupt", async ({ sessionId }) => (await interrupt(sm, sessionId), ok))
    .handle("session.compact", async ({ sessionId, instructions }) => (await compact(sm, sessionId, instructions), ok));
}

export function registerSessionRemoval(router: Router, sm: SessionCore, shell: ComposerShell) {
  const ok = { ok: true as const };
  router
    .handle("session.rename", async ({ sessionId, title }) => (await rename(sm, sessionId, title), ok))
    .handle("session.cliResumeCommand", ({ sessionId, nativeId }) => cliResumeCommand(sm, sessionId, nativeId))
    .handle("session.hasReply", ({ sessionId }) => hasReply(sm, sessionId))
    .handle("session.canDeleteNative", ({ sessionId }) => canDeleteNative(sm, sessionId))
    .handle("session.handoffPreview", ({ sessionId }) => handoffPreview(sm, sessionId))
    .handle("session.handoff", p => handoff(sm, p, () => {
      if (shell.isRunning(p.sessionId)) throw new Error("Finish or stop the shell command before moving this conversation.");
    }))
    .handle("session.handoffBackupPath", ({ sessionId, backupId }) => sm.handoffRecovery.reveal(sessionId, backupId))
    .handle("session.handoffBackupDiscard", ({ sessionId, backupId }) => discardHandoffBackup(sm, sessionId, backupId))
    .handle("session.worktreeRemoval", ({ sessionId }) => worktreeRemoval(sm, sessionId))
    .handle("session.delete", async ({ sessionId, deleteNative, ...removal }) => ({ ...ok, keptFolder: await deleteSession(sm, sessionId, deleteNative, removal) }))
    .handle("session.archive", async ({ sessionId, archived, ...removal }) => ({ ...ok, ...await archive(sm, sessionId, archived, removal) }));
}

export function registerHarnessRoutes(router: Router, sm: SessionCore, updates: UpdateCenter, watchProject: (adapter: Harness, cwd: string) => void) {
  router
    .handle("harness.list", () => listHarnesses(sm))
    .handle("harness.testAcp", ({ agent }) => sm.registry.test(agent))
    .handle("harness.probe", ({ harness, refresh }) => {
      if (refresh) {
        sm.probes.setupCache.delete(harness);
        sm.harnesses.get(harness)?.invalidateProbe?.();
      }
      return probeHarness(sm, harness, true);
    })
    .handle("harness.checkForUpdates", async ({ harness: id, refresh }) => {
      if (harness(sm, id).updates) return updates.release(id, refresh);
      const probe = await probeHarness(sm, id, true);
      return sm.probes.releases.check(harness(sm, id), probe, refresh);
    })
    .handle("harness.defaultMode", async ({ harness: id, cwd }) => {
      const adapter = harness(sm, id), dir = await draftFolder(sm, cwd);
      watchProject(adapter, dir);
      return { mode: await adapter.readDefaultMode?.(dir) };
    })
    .handle("harness.catalog", async ({ harness: id, cwd, sessionId }) => {
      const adapter = harness(sm, id);
      const entry = sessionId ? sm.entry(sessionId) : undefined;
      if (entry && entry.summary.harness !== id) throw new RpcError(ErrorCode.InvalidParams, "Choose the conversation's CLI.");
      const live = entry?.live ?? await entry?.starting;
      if (live?.catalog && !live.needsRestart) return live.catalog();
      if (live && !live.needsRestart && entry?.view?.catalog) return entry.view.catalog;
      const catalog = await adapter.catalog(await draftFolder(sm, entry?.summary.cwd ?? cwd));
      if (sm.harnesses.get(id) !== adapter) throw new RpcError(ErrorCode.Conflict, "CLI settings changed during discovery.");
      return catalog;
    })
    .handle("harness.draftEffort", async ({ harness: id, cwd, model }) =>
      harness(sm, id).draftEffort?.(await draftFolder(sm, cwd), model) ?? { validated: false, modelError: "Model validation is unavailable." })
    .handle("usage.context", ({ sessionId }) => contextUsage(sm, sessionId))
    .handle("usage.history", params => sm.repos.usage.history(params))
    .handle("usage.turns", ({ sessionId }) => sm.repos.usage.turns(sessionId))
    .handle("usage.limits", ({ harness }) => readUsageLimits(sm, harness));
}
