import { trackDelivery } from "./session-entry.ts";
import { openConversation } from "./session-lifecycle.ts";
import { confirmWorkspace } from "./session-workspace.ts";
import { folderKey, insideFolder, relativePath } from "@terret/platform";
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { GitError, canRenameHandoffFiles, handoffPreview as gitHandoffPreview, transferChanges, repoInfo, type RepoInfo } from "@terret/git";
import { BusyError, type Harness, type HarnessSession, type PersistenceHandle } from "@terret/harness-api";
import { CHATS_PROJECT_ID, DeliveryError, RpcError, type SessionFolders, type ParamsOf, type FileStat, SessionSettings } from "@terret/protocol";
import { LocalTerminalProcesses } from "./terminal-processes.ts";
import { addSessionWorktree, newWorktreeLocation, requireWorktreeFolder } from "./session-worktree.ts";
import type { Entry, SessionCore } from "./session-core.ts";
import * as removal from "./session-removal.ts";
import * as registry from "./harness-registry.ts";
import * as launch from "./launch-config.ts";

export function handoffEntry(core: SessionCore, id: string) {
  const entry = core.deliverySession(id);
  if (entry.summary.worktree || entry.summary.sharedWorktree || entry.summary.projectId === CHATS_PROJECT_ID ||
      core.repos.teams.hasTeamHistory(id) || entry.joining || entry.nativeMutation || entry.syncingNative) {
    throw new Error("This conversation cannot move to a new worktree.");
  }
  if (core.isBusy(entry, "checkout")) throw new BusyError();
  return entry;
}

export function handoffCleanupBlock(core: SessionCore, entry: Entry, info: RepoInfo) {
  if (!canRenameHandoffFiles(info)) return "different-volume" as const;
  return removal.checkoutPeers(core, entry, info.root).length ? "other-conversation" as const : null;
}

export async function recoverHandoffs(core: SessionCore) {
  for (const id of await core.handoffRecovery.recover()) refreshHandoffBackups(core, id);
}

export function discardHandoffBackup(core: SessionCore, id: string, backupId: string) {
  const result = core.handoffRecovery.discard(id, backupId);
  refreshHandoffBackups(core, id);
  return result;
}

export function refreshHandoffBackups(core: SessionCore, id: string) {
  const entry = core.entries.get(id);
  if (!entry) return;
  const handoffBackups = core.handoffRecovery.list(id);
  if (handoffBackups.length || entry.summary.handoffBackups?.length) core.updateSummary(entry, { handoffBackups }, false);
}

export async function handoffPreview(core: SessionCore, id: string) {
  const entry = handoffEntry(core, id);
  const { cwd } = entry.summary;
  const info = await core.checkpoints.repo(cwd);
  if (!info?.head) throw new Error("Worktree handoff needs a repository with a commit.");
  try {
    const preview = await gitHandoffPreview(info.root);
    return { ...preview, fingerprint: handoffFingerprint(cwd, preview), cleanupBlock: handoffCleanupBlock(core, entry, info) };
  } catch (error) {
    throw handoffGitError(error, "worktree.preview", "Could not inspect the checkout for handoff.");
  }
}

export async function handoff(core: SessionCore, { sessionId, branch, clean, fingerprint, setup }: ParamsOf<"session.handoff">, requireShellIdle: () => void) {
  const entry = handoffEntry(core, sessionId);
  const { cwd, nativeId, harness } = entry.summary;
  const info = await repoInfo(cwd);
  if (!info?.head) throw staleHandoff();
  const preview = await gitHandoffPreview(info.root).catch(error => {
    throw handoffGitError(error, "worktree.preview", "Could not inspect the checkout for handoff.");
  });
  if (handoffFingerprint(cwd, preview) !== fingerprint || entry.summary.cwd !== cwd || entry.summary.nativeId !== nativeId)
    throw staleHandoff();
  const adapter = registry.harness(core, harness);
  let handle = nativeId ? { harness, nativeId, cwd: entry.summary.settings.transcriptCwd ?? cwd } : null;
  if (handle && !adapter.nativeLocation?.locate) throw new Error("The CLI cannot relocate this conversation.");
  const source = handle && (entry.live || core.repos.items.hasModelPrompt(sessionId) || core.repos.items.hasAgentReply(sessionId))
    ? await core.lifecycle.ensureLive(entry) : undefined;
  const permission = source ? await launch.confirmedPermission(source) : undefined;
  const originalSettings = entry.summary.settings;
  const extraRoots = originalSettings.extraRoots ?? [];
  const settings = { ...originalSettings, transcriptCwd: undefined, extraRoots };
  handoffEntry(core, sessionId);
  if (entry.summary.cwd !== cwd || entry.summary.nativeId !== nativeId) throw new BusyError();
  return trackDelivery(core, core.lifecycle.whileGoingOffline([entry], async () => {
    requireShellIdle();
    entry.locatingNative = true;
    core.nativeHistory.invalidate(entry);
    try {
      await core.lifecycle.closeLive(entry);
      if (handle && !entry.view?.goal && !core.repos.native.firstInput(sessionId) &&
          !core.repos.items.hasModelPrompt(sessionId) && !core.repos.items.hasAgentReply(sessionId)) {
        const lookup = await adapter.history?.lookup?.(handle.nativeId, AbortSignal.timeout(5_000), undefined, handle.cwd);
        if (lookup?.state === "gone") handle = null; // The first prompt can create a rollout in the new folder.
      }
      const result = await core.checkpoints.inRepo(cwd, async () => {
        const info = await core.checkpoints.repo(cwd);
        if (!info) throw staleHandoff();
        const checkCleanup = () => {
          if (!clean) return;
          const blocked = handoffCleanupBlock(core, entry, info);
          if (blocked) throw new DeliveryError(blocked === "different-volume"
            ? "The source and backup are on different volumes. Keep the original changes to continue."
            : "Another conversation uses this checkout. Keep the original changes to continue.",
            { operation: "worktree.handoff", category: "conflict", exitCode: null });
        };
        checkCleanup();
        if (insideFolder(info.root, core.worktreesDir)) throw new Error("The worktree destination is inside the source checkout.");
        if (folderKey(info.root) !== folderKey(preview.root) || folderKey(info.gitDir) !== folderKey(preview.gitDir) ||
            info.branch !== preview.sourceBranch || info.head !== preview.head) throw staleHandoff();
        const { path } = newWorktreeLocation(core.worktreesDir, info.root, randomUUID());
        const next = join(path, relativePath(info.root, cwd));
        const checkFolder = () => requireWorktreeFolder(path, next);
        let warning: string | undefined;
        const owner = randomUUID();
        const recovery = core.handoffRecovery.begin({ id: owner, sessionId, source: cwd, destination: next, worktree: path,
          gitDir: info.gitDir }, info.commonDir, clean);
        const finish = () => {
          try { return recovery.finish(); }
          catch (error) {
            core.log.warn("delivery failed", { operation: "worktree.handoff", category: "io" });
            const location = recovery.cleanup?.backup;
            warning = error instanceof DeliveryError ? error.message : location ? "The handoff backup remains at " + location + "." : undefined;
          }
        };
        let operation: "worktree.create" | "worktree.handoff" = "worktree.create";
        let verifyingDestination = false;
        try {
          await addSessionWorktree(cwd, path, branch);
          operation = "worktree.handoff";
          const cleanup = recovery.cleanup;
          warning = await transferChanges(info.root, path, preview.fingerprint, cleanup ? { ...cleanup, beforeCleanup: () => {
            checkCleanup();
            cleanup.beforeCleanup();
          } } : undefined, async () => {
            checkFolder();
            if (setup) {
              const proc = new LocalTerminalProcesses().run(next, setup);
              const timeout = setTimeout(() => proc.stop(), 120_000);
              try {
                const result = await proc.done;
                if (result.stopped || result.exitCode !== 0) throw new DeliveryError("Worktree setup failed.", {
                  operation: "worktree.setup", category: result.stopped ? "timeout" : result.exitCode === null ? "launch" : "exit",
                  exitCode: result.exitCode, output: result.output || undefined,
                });
              } finally { clearTimeout(timeout); }
            }
            checkFolder();
            if (handle) {
              await adapter.nativeLocation?.locate!(handle, next);
              verifyingDestination = true;
              await verifyHandoffDestination(core, entry, adapter, handle, { cwd: next, extraRoots }, permission);
            }
          }, () => {
            checkCleanup();
            checkFolder();
            if (!isDeepStrictEqual(originalSettings, entry.summary.settings)) throw new Error("The chat settings changed during handoff.");
            core.repos.sessions.handoffSession(sessionId, next, { path, branch }, settings, info.root);
          }, { gitDir: preview.gitDir, branch: preview.sourceBranch });
        } catch (error) {
          const destination = existsSync(path) ? " Inspect the new worktree at " + path + "." : "";
          const backup = finish();
          const retained = backup ? " Original files and recovery details are in " + backup.path + "." : warning ? " " + warning : "";
          const message = "Handoff stopped. The conversation is still in " + cwd + "." + destination + retained;
          if (verifyingDestination) {
            const original = entry.summary.settings;
            const restored = launch.preserveResumeRoots(core, sessionId, harness, original, extraRoots);
            if (restored !== original) core.updateSummary(entry, { settings: restored }, false);
          }
          if (error instanceof DeliveryError) throw new DeliveryError(error.message + " " + message, error.failure);
          if (operation === "worktree.create" && error instanceof RpcError) {
            throw new DeliveryError(error.message + " " + message, { operation, category: "conflict", exitCode: null });
          }
          if (error instanceof GitError) throw handoffGitError(error, operation, message);
          if (verifyingDestination && error instanceof Error)
            throw new DeliveryError(error.message + " " + message, { operation, category: "conflict", exitCode: null });
          throw new DeliveryError(message, { operation, category: "io", exitCode: null });
        }
        const backup = finish();
        if (entry.view) {
          const moved = core.repos.checkpoints.listTurnFiles(sessionId) as Record<string, FileStat[]>;
          for (const [turnId, files] of Object.entries(moved)) core.apply(entry, { type: "turn.changes", turnId, files });
        }
        entry.foldersVersion = randomUUID();
        core.updateSummary(entry, { cwd: next, worktree: { path, branch }, status: "idle", settings }, false, false);
        core.notifyAll("nativeSessions.changed", {});
        if (handle) {
          try { await adapter.nativeLocation?.finish?.(handle, next); }
          catch (err) {
            core.log.warn("could not finish native history relocation", { sessionId, err: String(err) });
            warning = [warning, "A copy of the CLI history remains in the original folder."].filter(Boolean).join(" ");
          }
        }
        return { cwd: next, warning, backup };
      }, true);
      if (!result) throw new Error("The source checkout is unavailable.");
      return result;
    } finally {
      delete entry.locatingNative;
      refreshHandoffBackups(core, sessionId);
    }
  }, "handoff"));
}

/** Confirm the move against the real destination before changing the source checkout. */
export async function verifyHandoffDestination(core: SessionCore, entry: Entry, adapter: Harness, handle: PersistenceHandle,
  folders: SessionFolders, permission: SessionSettings["permissionReport"]) {
  const config = launch.configFor(core, entry);
  let destination: HarnessSession | undefined;
  try {
    destination = await openConversation(adapter, {
      ...config, cwd: folders.cwd, folders, transcriptCwd: undefined,
      effortState: undefined, onMcpConfigRead: undefined, onRestart: undefined,
    }, { ...handle, cwd: folders.cwd });
    const active = await launch.confirmedPermission(destination);
    if (permission && !isDeepStrictEqual(permission, active))
      throw new Error("The destination reports different permissions. Review the CLI settings before moving.");
    const workspace = await destination.readWorkspace?.();
    if (workspace) confirmWorkspace(workspace, folders);
  } finally {
    core.toolServers.revoke?.(entry.summary.id);
    await destination?.close();
  }
}

function handoffGitError(error: unknown, operation: "worktree.preview" | "worktree.create" | "worktree.handoff", message: string) {
  return error instanceof GitError ? new DeliveryError(message, { operation, category: "exit", exitCode: error.exitCode,
    output: error.stderr.slice(0, 16_384) }) : error;
}

function handoffFingerprint(cwd: string, preview: Awaited<ReturnType<typeof gitHandoffPreview>>) {
  return createHash("sha256").update(JSON.stringify([folderKey(cwd), folderKey(preview.root),
    folderKey(preview.gitDir), preview.sourceBranch, preview.fingerprint])).digest("hex");
}

function staleHandoff() {
  return new DeliveryError("The checkout changed. Review the handoff again.",
    { operation: "worktree.handoff", category: "conflict", exitCode: null });
}
