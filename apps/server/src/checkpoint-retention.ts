import { folderKey } from "@terret/platform";
import { existsSync, statSync } from "node:fs";
import { deleteRefs } from "@terret/git";
import type { Repos } from "@terret/store";
import { Checkpointer, turnRefs } from "./checkpoints.ts";
import type { Logger } from "./log.ts";

export const DAY = 24 * 60 * 60 * 1000;

/** The project checkout still owns the refs after an archived worktree has been removed. */
export function checkpointFolder(session: { cwd: string; worktree: unknown }, projectPath: string): string {
  return session.worktree || !existsSync(session.cwd) ? projectPath : session.cwd;
}

export async function sweepCheckpoints(repos: Repos, checkpoints: Checkpointer, log: Logger, retentionDays: number): Promise<Set<string>> {
  const cutoff = Date.now() - retentionDays * DAY;
  const pruned = new Set<string>();
  const projects = new Map(repos.projects.listProjects().map(p => [p.id, p.path]));
  const sessions = repos.sessions.listSessions(true);
  const folders = new Map<string, string[]>();
  for (const s of sessions) {
    if (!s.archived) continue;
    const cwd = checkpointFolder(s, s.worktreeSource ?? projects.get(s.projectId)!);
    if (!folders.has(cwd)) folders.set(cwd, []);
    folders.get(cwd)!.push(s.id);
  }
  const repositories = new Map<string, { cwd: string; ids: string[] }>();
  for (const [cwd, ids] of folders) {
    const info = await checkpoints.repo(cwd);
    if (!info) continue;
    const key = folderKey(info.commonDir);
    const existing = repositories.get(key);
    if (existing) existing.ids.push(...ids);
    else repositories.set(key, { cwd, ids });
  }
  for (const { cwd, ids } of repositories.values()) {
    try {
      await checkpoints.maintenance(cwd, async () => {
        // Git survives a store restore. Only rows in this store authorize expiry.
        const expired = new Map<string, string[]>();
        const refs = new Set<string>();
        for (const id of ids) {
          const session = repos.sessions.getSession(id);
          if (!session?.archived) continue;
          const tree = session.worktree ?? session.sharedWorktree;
          if (tree && statSync(tree.path, { throwIfNoEntry: false })) continue;
          const turns = repos.checkpoints.expiredCheckpointTurns(id, cutoff);
          if (turns.length) expired.set(id, turns);
          for (const turn of turns) {
            for (const ref of turnRefs(id, turn)) refs.add(ref);
          }
        }
        const count = await deleteRefs(cwd, [...refs]);
        repos.transaction(() => {
          for (const [id, turns] of expired) repos.checkpoints.deleteCheckpoints(id, turns);
        });
        for (const id of expired.keys()) pruned.add(id);
        return count;
      });
    } catch (err) {
      log.warn("checkpoint retention failed", { cwd, err: String(err) });
    }
  }
  return pruned;
}

import type { SessionCore } from "./session-core.ts";
import { sendMetadata } from "./session-transcript.ts";
import type { FileStat } from "@terret/protocol";

type RetentionHost = Pick<SessionCore, "repos" | "log" | "checkpoints" | "entries" | "checkpointRetentionDays" | "notifyClient">;

export class CheckpointRetention {
  private readonly host: RetentionHost;
  pending?: Promise<void>;

  constructor(host: RetentionHost) { this.host = host; }

  sweep(): Promise<void> {
    return this.pending ??= sweepCheckpoints(this.host.repos, this.host.checkpoints, this.host.log, this.host.checkpointRetentionDays()).then(pruned => {
      for (const id of pruned) {
        const e = this.host.entries.get(id);
        if (!e?.view) continue;
        e.view = { ...e.view, turnChanges: this.host.repos.checkpoints.listTurnFiles(e.summary.id) as Record<string, FileStat[]> };
        sendMetadata(this.host, e, { turnChanges: e.view.turnChanges });
      }
    }).catch(err => this.host.log.warn("checkpoint sweep failed", { err: String(err) }))
      .finally(() => { this.pending = undefined; });
  }

}
