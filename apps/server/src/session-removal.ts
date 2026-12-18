import { isTeamMember } from "./session-membership.ts";
import { insideFolder } from "@terret/platform";
import { countRunningSubagents } from "./session-entry.ts";
import { realpathSync } from "node:fs";
import { existsSync, statSync } from "node:fs";
import { GitError, registeredWorktree, removeWorktree, worktreeChanges } from "@terret/git";
import { removeDocumentCopy } from "./document-copies.ts";
import { ErrorCode, RpcError, type ParamsOf } from "@terret/protocol";
import { checkpointFolder } from "./checkpoint-retention.ts";
import type { Entry, SessionCore } from "./session-core.ts";
import * as registry from "./harness-registry.ts";
import * as projects from "./projects.ts";

type WorktreeRemoval = Omit<ParamsOf<"session.archive">, "sessionId" | "archived">;

export function rename(core: SessionCore, sessionId: string, title: string): Promise<void> {
  core.requireNativeHistory(sessionId);
  return core.nativeHistory.commitNativeHistory(core.entry(sessionId), { title })();
}

export async function archive(core: SessionCore, sessionId: string, archived: boolean, { removeWorktree, confirmedWorktreeUsers = 0, confirmedChanges, confirmedSubagents = 0 }: WorktreeRemoval = {}) {
  const entry = core.entry(sessionId);
  core.requireNativeHistory(sessionId);
  if (!archived) {
    await entry.offlineWork?.catch(() => {});
    await core.retention.pending;
    const writeNative = core.nativeHistory.commitNativeHistory(entry, { archived });
    try {
      await writeNative();
      return { keptFolder: null };
    } catch (err) {
      return { keptFolder: null, warning: err instanceof Error ? err.message : String(err) };
    }
  }
  const checkDescendants = () => {
    const running = core.delegation.descendants(sessionId).filter(row => core.delegation.running(row));
    if (running.length) throw new RpcError(ErrorCode.Conflict, `Stop the running delegated chats before archiving: ${running.map(row => core.entries.get(row.id)?.summary.title ?? row.spec.title).join(", ")}.`);
  };
  if (countRunningSubagents(entry.view) > confirmedSubagents) throw new RpcError(ErrorCode.Conflict, "Review the running subagents before closing this conversation.");
  const peers = removeWorktree ? confirmWorktreeRemoval(core, entry, confirmedWorktreeUsers) : [];
  let writeNative!: () => Promise<void>;
  return core.lifecycle.whileGoingOffline([entry, ...peers], async () => {
    try {
      if (entry.live || entry.starting) {
        await core.lifecycle.closeLive(entry);
        core.updateSummary(entry, { status: "idle" }, false);
      }
    } catch (err) {
      return archiveCleanupFailure(core, entry, removeWorktree, err);
    }
    const nativeWarning = await writeNative().then(() => undefined, err => archiveCleanupFailure(core, entry, false, err).warning);
    if (!removeWorktree) return { keptFolder: null, warning: nativeWarning };
    const cleanup = await removeSessionWorktree(core, entry, peers, confirmedWorktreeUsers, confirmedChanges)
      .catch(err => archiveCleanupFailure(core, entry, true, err));
    return { keptFolder: cleanup.keptFolder, warning: [nativeWarning, cleanup.warning].filter(Boolean).join(" ") || undefined };
  }, "closing", () => { writeNative = core.nativeHistory.commitNativeHistory(entry, { archived }, checkDescendants); });
}

export function canDeleteNative(core: SessionCore, sessionId: string): boolean {
  const { harness, nativeId, nativeGone } = core.entry(sessionId).summary;
  return !!nativeId && !nativeGone && !!core.harnesses.get(harness)?.history?.delete && core.repos.items.hasAgentReply(sessionId);
}

export function hasReply(core: SessionCore, sessionId: string): boolean {
  core.entry(sessionId);
  return core.repos.items.hasAgentReply(sessionId);
}

function archiveCleanupFailure(core: SessionCore, entry: Entry, removeWorktree: boolean | undefined, err: unknown) {
  const warning = err instanceof Error ? err.message : String(err);
  core.log.warn("archive cleanup failed", { sessionId: entry.summary.id, warning });
  const path = entry.summary.worktree?.path;
  return { keptFolder: removeWorktree && path && existsSync(path) ? path : null, warning };
}

export async function deleteSession(core: SessionCore, sessionId: string, deleteNative = false, { removeWorktree = true, confirmedWorktreeUsers = 0, confirmedChanges,
  confirmedSubagents = 0, confirmedDelegates = [] }: WorktreeRemoval & { confirmedDelegates?: string[] } = {}) {
  const entry = core.entry(sessionId);
  if (core.repos.teams.hasTeamHistory(sessionId)) {
    throw new RpcError(ErrorCode.Conflict, "An existing team needs this session's checkpoints. Archive the session instead.");
  }
  if (countRunningSubagents(entry.view) > confirmedSubagents) throw new RpcError(ErrorCode.Conflict, "Review the running subagents before closing this conversation.");
  const rows = core.delegation.descendants(sessionId);
  const children = rows.flatMap(row => core.entries.get(row.id) ?? []);
  if (children.some(child => !confirmedDelegates.includes(child.summary.id)))
    throw new RpcError(ErrorCode.Conflict, `Confirm deletion of the delegated chats: ${children.map(child => child.summary.title).join(", ")}.`);
  if (children.some(child => core.repos.teams.hasTeamHistory(child.summary.id)))
    throw new RpcError(ErrorCode.Conflict, "A team needs a delegated chat's checkpoints. Archive this conversation instead.");
  const peers = removeWorktree ? confirmWorktreeRemoval(core, entry, confirmedWorktreeUsers) : [];
  return core.lifecycle.whileGoingOffline([...new Set([entry, ...peers, ...children])], async () => {
    core.delegation.stop(sessionId);
    const group = [entry, ...children];
    await Promise.all(group.map(async chat => { await core.lifecycle.closeLive(chat); await chat.nativeMutation; }));
    if (deleteNative) await core.nativeHistory.deleteNative(entry);
    let keptFolder: string | null;
    try {
      const project = core.repos.projects.getProject(entry.summary.projectId)!;
      const source = core.repos.sessions.getSession(sessionId)?.worktreeSource ?? project.path;
      const tree = entry.summary.worktree;
      keptFolder = tree && statSync(tree.path, { throwIfNoEntry: false }) ? tree.path : null;
      if (removeWorktree) ({ keptFolder } = await removeSessionWorktree(core, entry, peers, confirmedWorktreeUsers, confirmedChanges));
      if (!keptFolder) await core.checkpoints.removeRefs(checkpointFolder(entry.summary, source), `refs/terret/${sessionId}/`);
      // Each child keeps its own checkout by default, including its branch and checkpoint refs.
      for (const child of children) if (!child.summary.worktree || !existsSync(child.summary.worktree.path)) {
        await core.checkpoints.removeRefs(checkpointFolder(child.summary, entry.summary.cwd), `refs/terret/${child.summary.id}/`);
      }
      for (const chat of group) core.repos.sessions.releaseDocumentCopies(chat.summary.id, removeDocumentCopy);
      core.repos.sessions.deleteSessions(group.map(chat => chat.summary.id));
    } catch (err) {
      if (!deleteNative) throw err;
      if (core.history.enabled) core.notifyAll("nativeSessions.changed", {});
      const cli = registry.harness(core, entry.summary.harness).displayName;
      throw new RpcError(ErrorCode.Conflict, `Deleted from ${cli}. Terret could not finish deleting its copy. ${err instanceof Error ? err.message : String(err)}`);
    }
    for (const chat of group) core.unregister(chat);
    if (core.history.enabled) projects.projectsChanged(core);
    return keptFolder;
  }, "deleting");
}

async function verifyWorktree(core: SessionCore, entry: Entry, tree: NonNullable<Entry["summary"]["worktree"]>) {
  const project = core.repos.sessions.getSession(entry.summary.id)?.worktreeSource ?? core.repos.projects.getProject(entry.summary.projectId)?.path;
  return project && registeredWorktree(project, tree.path, tree.branch);
}

export async function worktreeRemoval(core: SessionCore, sessionId: string) {
  const entry = core.entry(sessionId), tree = entry.summary.worktree;
  if (!tree || !statSync(tree.path, { throwIfNoEntry: false })) return null;
  if (!await verifyWorktree(core, entry, tree)) throw new RpcError(ErrorCode.Conflict, "The folder no longer contains its registered Terret worktree.");
  return { changes: await worktreeChanges(tree.path), users: worktreePeers(core, entry).length };
}

export function worktreePeers(core: SessionCore, owner: Entry): Entry[] {
  const tree = owner.summary.worktree;
  if (!tree || !existsSync(tree.path)) return [];
  return checkoutPeers(core, owner, tree.path);
}

export function checkoutPeers(core: SessionCore, owner: Entry, root: string): Entry[] {
  return [...core.entries.values()].filter(e => e !== owner && !e.summary.archived &&
    [e.summary.cwd, ...e.summary.settings.extraRoots ?? []].some(path => containsCheckout(root, path)));
}

export function confirmWorktreeRemoval(core: SessionCore, owner: Entry, confirmed: number): Entry[] {
  const peers = worktreePeers(core, owner), users = peers.length;
  if (users && users !== confirmed) throw new RpcError(ErrorCode.Conflict,
    `${users} other ${users === 1 ? "session uses" : "sessions use"} this worktree folder. Confirm removal to continue.`);
  if (peers.some(e => e.summary.continuedFrom && e.summary.sharedWorktree?.path === owner.summary.worktree?.path))
    throw new RpcError(ErrorCode.Conflict, "A continued chat is using this worktree. Keep its folder or archive that chat first.");
  if (peers.some(e => e.starting || core.isBusy(e))) throw new RpcError(ErrorCode.Conflict,
    "Another session is working in this folder. Let it finish or stop its turn before removing the folder.");
  return peers.filter(e => !isTeamMember(core, e.summary.id));
}

export async function removeSessionWorktree(core: SessionCore, entry: Entry, peers: Entry[], confirmed: number, confirmedChanges?: string) {
  const { worktree } = entry.summary;
  if (!worktree || !statSync(worktree.path, { throwIfNoEntry: false })) return { keptFolder: null };
  const warning = "The folder no longer contains its registered Terret worktree.";
  if (!await verifyWorktree(core, entry, worktree)) return { keptFolder: worktree.path, warning };
  // Even an idle CLI can hold its cwd open on Windows.
  for (const peer of peers) {
    if (!peer.live && !peer.starting) continue;
    await core.lifecycle.closeLive(peer);
    core.updateSummary(peer, { status: "idle" }, false);
  }
  await core.releaseFolder(worktree.path);
  let changes;
  try {
    changes = await worktreeChanges(worktree.path);
  } catch (err) {
    core.log.warn("Keeping a worktree Git could not inspect", { path: worktree.path, err: String(err) });
    return { keptFolder: worktree.path, warning: "Git could not inspect the worktree. " + (err instanceof Error ? err.message : String(err)) };
  }
  if (changes.count && changes.fingerprint !== confirmedChanges) return { keptFolder: worktree.path };
  if (confirmWorktreeRemoval(core, entry, confirmed).some(peer => !peers.includes(peer))) {
    throw new RpcError(ErrorCode.Conflict, "The conversations using this folder changed. Review the removal again.");
  }
  try {
    const info = await verifyWorktree(core, entry, worktree);
    if (!info) return { keptFolder: worktree.path, warning };
    await removeWorktree(info.commonDir, worktree.path, { force: changes.count > 0 });
    return { keptFolder: null };
  } catch (err) {
    const reason = err instanceof GitError ? err.stderr.trim() : String(err);
    throw new RpcError(ErrorCode.Conflict, `Could not remove the worktree folder: ${reason}`);
  }
}

function containsCheckout(root: string, cwd: string) {
  if (insideFolder(root, cwd)) return true;
  try { return insideFolder(realpathSync.native(root), realpathSync.native(cwd)); }
  catch { return false; }
}
