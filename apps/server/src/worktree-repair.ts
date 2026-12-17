import { folderKey, insideFolder, relativePath } from "@terret/platform";
import { type Harness } from "@terret/harness-api";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { repairWorktrees as repairGitWorktrees } from "@terret/git";
import { CHATS_PROJECT_ID, SessionSettings } from "@terret/protocol";
import { Repos, type Store } from "@terret/store";
import type { Logger } from "./log.ts";

const workspacePaths = SessionSettings.pick({ transcriptCwd: true, extraRoots: true });

/** Update stored paths and queue the native transcript moves together so an interrupted move can retry. */
export async function repairWorktrees(store: Store, dataDir: string, log: Logger, adapters: readonly Harness[]) {
  const repos = new Repos(store), { worktrees } = repos, current = resolve(dataDir, "worktrees");
  const saved = worktrees.location();
  const sessions = repos.sessions.listSessions(true);
  const moves = worktrees.pendingTranscriptMoves();
  const relocators = adapters.filter(adapter => adapter.nativeLocation?.relocateTranscripts);
  const chats = repos.projects.getProject(CHATS_PROJECT_ID);
  const previous = saved?.path;
  const moved = !!previous && !!relativePath(previous, current);
  if (previous && (moved || saved?.retryGit)) {
    let retryGit = false;
    const oldChats = chats?.path, newChats = oldChats && resolve(dataDir, "chats");
    const relocate = (path: string) => insideFolder(previous, path) ? join(current, relativePath(previous, path))
      : oldChats && newChats && insideFolder(oldChats, path) ? join(newChats, relativePath(oldChats, path)) : path;
    const projects = new Map<string, Set<string>>();
    function add(project: string, path: string) {
      if (!projects.has(project)) projects.set(project, new Set());
      if (existsSync(path)) projects.get(project)!.add(path);
    }
    for (const s of sessions) if (s.worktree) {
      add(s.worktreeSource ? relocate(s.worktreeSource) : repos.projects.getProject(s.projectId)!.path, relocate(s.worktree.path));
    }
    const linked = worktrees.linkedFolders();
    for (const row of linked) add(repos.projects.getProject(row.projectId)!.path, join(current, row.folder));
    for (const [project, paths] of projects) {
      try { await repairGitWorktrees(project, paths); }
      catch (err) {
        retryGit = true;
        log.warn("worktree repair will retry at startup", { project, err: String(err) });
      }
    }
    store.transaction(() => {
      const queued = new Set<string>();
      const workingFolder = (path: string) => {
        const next = relocate(path);
        const key = folderKey(path);
        if (relativePath(path, next) && !queued.has(key)) {
          queued.add(key);
          if (relocators.length) moves.set(resolve(path), next);
        }
        return next;
      };
      // A second move can happen while a file from the first one is still locked.
      for (const [from, to] of moves) moves.set(from, relocate(to));
      if (newChats) repos.projects.relocateProject(CHATS_PROJECT_ID, newChats);
      for (const s of sessions) {
        if (s.nativeId && s.worktree && repos.native.location(s.harness, s.nativeId) === s.cwd) {
          repos.native.setWorktreeLocation(s.harness, s.nativeId, relocate(s.cwd));
        }
        const settings = workspacePaths.parse(s.settings);
        if (s.nativeId) workingFolder(settings.transcriptCwd ?? s.cwd);
        repos.sessions.relocatePaths(s.id, relocate(s.cwd), s.worktree ? relocate(s.worktree.path) : null,
          s.sharedWorktree ? relocate(s.sharedWorktree.path) : null, s.worktreeSource && relocate(s.worktreeSource));
        if (settings.transcriptCwd || settings.extraRoots?.length) {
          repos.sessions.updateSession(s.id, { settings: { ...s.settings as object,
            transcriptCwd: settings.transcriptCwd && relocate(settings.transcriptCwd),
            extraRoots: settings.extraRoots?.map(relocate) } });
        }
      }
      for (const row of linked) workingFolder(join(previous, row.folder));
      worktrees.relocateRecordedPaths(previous, current, relocate);
      worktrees.saveTranscriptMoves(moves);
      worktrees.saveLocation(current, retryGit);
    });
  } else if (!saved) {
    worktrees.saveLocation(current);
  }
  if (relocators.length && moves.size) {
    const relocatedSessions = repos.sessions.listSessions(true);
    for (const [from, to] of moves) {
      try {
        for (const adapter of relocators) {
          const ids = relocatedSessions.flatMap(s => s.harness === adapter.id && s.nativeId &&
            folderKey(workspacePaths.parse(s.settings).transcriptCwd ?? s.cwd) === folderKey(to) ? [s.nativeId] : []);
          await adapter.nativeLocation?.relocateTranscripts!(from, to, new Set(ids));
        }
        moves.delete(from);
        worktrees.saveTranscriptMoves(moves);
      } catch (err) {
        log.warn("Native transcript folder move will retry at startup", { from, to, err: String(err) });
      }
    }
  }
  return moved;
}
