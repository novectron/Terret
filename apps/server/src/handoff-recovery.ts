import { folderKey } from "@terret/platform";
import { noticeItem } from "./notice-item.ts";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { releaseHandoffLock } from "@terret/git";
import { DeliveryError } from "@terret/protocol";
import type { HandoffRecord, Repos } from "@terret/store";
import type { Logger } from "./log.ts";

export class HandoffRecovery {
  private readonly repos: Repos;
  private readonly log: Logger;
  constructor(repos: Repos, log: Logger) {
    this.repos = repos;
    this.log = log;
  }

  begin(fields: Omit<HandoffRecord, "phase" | "backup">, gitCommonDir: string, clean: boolean) {
    const { id } = fields;
    const commonDir = clean ? realpathSync.native(gitCommonDir) : undefined;
    const backup = commonDir ? { commonDir, path: join(commonDir, "terret-handoff", id), marker: randomUUID() } : null;
    const record: HandoffRecord = { ...fields, gitDir: realpathSync.native(fields.gitDir), phase: "preparing", backup };
    this.repos.handoffs.beginHandoff(record);
    if (backup) {
      try {
        const parent = dirname(backup.path);
        mkdirSync(parent, { recursive: true, mode: 0o700 });
        if (!isOriginalDirectory(parent)) throw new Error("Handoff backup folder is linked.");
        mkdirSync(backup.path, { mode: 0o700 });
        writeFileSync(join(backup.path, "backup-id"), backup.marker, { flag: "wx", flush: true });
      } catch {
        this.repos.handoffs.setHandoffPhase(id, "retained");
        throw unavailable(record, "worktree.handoff");
      }
    }
    let keep = false;
    const checkBackup = () => {
      if (!checkedPath(record)) throw unavailable(record, "worktree.handoff");
    };
    return {
      cleanup: backup ? { backup: backup.path, owner: id, checkBackup, beforeCleanup: () => {
        checkBackup();
        this.repos.handoffs.setHandoffPhase(id, "cleaning");
      }, retainBackup: () => { keep = true; } } : undefined,
      finish: () => {
        if (backup) {
          const path = checkedPath(record);
          if (!path) {
            this.repos.handoffs.setHandoffPhase(id, "retained");
            throw unavailable(record, "worktree.handoff");
          }
          this.repos.handoffs.setHandoffPhase(id, "retained");
          if (keep || existsSync(join(record.gitDir, "terret-handoff-" + id))) return { id, path };
          rmSync(path, { recursive: true, maxRetries: 3 });
        }
        this.repos.handoffs.endHandoff(id);
      },
    };
  }

  async recover() {
    const affected = new Set<string>();
    for (const record of this.repos.handoffs.handoffs()) {
      const { id, gitDir, sessionId, source, destination, worktree } = record;
      if (record.backup) affected.add(sessionId);
      const path = checkedPath(record);
      let lockLocation = "";
      if (path) {
        try {
          if (!isOriginalDirectory(gitDir)) throw new Error("Git metadata is unavailable.");
          await releaseHandoffLock(gitDir, id);
        } catch { lockLocation = "Check the source Git metadata at " + gitDir + " for an index lock."; }
      }
      if (record.phase === "retained" && path && !lockLocation) continue;
      const session = this.repos.sessions.getSession(sessionId);
      const bound = !!session && folderKey(session.cwd) === folderKey(destination);
      const text = [
        record.phase === "retained" ? "" : bound ? "Terret closed after moving this conversation to " + destination + "."
          : "Terret closed during handoff. The conversation was still in " + source + ".",
        record.phase !== "retained" && !bound && existsSync(worktree) ? "The new worktree remains at " + worktree + "." : "",
        path ? "Original files and recovery details are in " + path + "."
          : !record.backup ? "" : unavailable(record, "worktree.handoff").message,
        lockLocation,
      ].filter(Boolean).join(" ");
      if (session) {
        const item = noticeItem(text, "warning", { id });
        this.repos.items.upsertItem(sessionId, id, null, item);
      }
      if (!record.backup) this.repos.handoffs.endHandoff(id);
      else this.repos.handoffs.setHandoffPhase(id, "retained");
      if ((!path && record.backup) || lockLocation) this.log.warn("delivery failed", { operation: "worktree.handoff", category: "io" });
    }
    return affected;
  }

  list(sessionId: string) {
    return this.repos.handoffs.retainedForSession(sessionId).flatMap(({ id, backup }) => backup ? [{ id, path: backup.path }] : []);
  }

  private retainedBackup(sessionId: string, id: string) {
    const record = this.repos.handoffs.getHandoff(id);
    if (record?.sessionId === sessionId && record.phase === "retained") return record;
  }

  reveal(sessionId: string, id: string) {
    const record = this.retainedBackup(sessionId, id);
    const path = record && checkedPath(record);
    if (!path) throw unavailable(record, "worktree.handoff");
    return { path };
  }

  discard(sessionId: string, id: string) {
    const record = this.retainedBackup(sessionId, id);
    const path = record && checkedPath(record);
    if (!path) throw unavailable(record, "worktree.discard");
    try {
      rmSync(path, { recursive: true });
      this.repos.handoffs.endHandoff(id);
      return { ok: true as const };
    } catch {
      throw new DeliveryError("Could not discard the saved originals at " + path + ".", { operation: "worktree.discard", category: "io", exitCode: null });
    }
  }
}

function isOriginalDirectory(path: string) {
  return lstatSync(path).isDirectory() && folderKey(realpathSync.native(path)) === folderKey(path);
}

function checkedPath({ id, backup }: HandoffRecord) {
  if (!backup) return;
  const { commonDir, path, marker } = backup;
  try {
    const parent = join(commonDir, "terret-handoff");
    if (basename(path) !== id || path !== join(parent, id) || !isOriginalDirectory(commonDir) || !isOriginalDirectory(parent) || !isOriginalDirectory(path)) return;
    const file = join(path, "backup-id");
    if (lstatSync(file).isFile() && readFileSync(file, "utf8") === marker) return path;
  } catch { /* A missing or redirected backup stays recorded. */ }
}

function unavailable(record: HandoffRecord | undefined, operation: "worktree.handoff" | "worktree.discard") {
  return new DeliveryError("This handoff backup is unavailable." + (record?.backup ? " Recorded location " + record.backup.path + "." : ""),
    { operation, category: "unavailable", exitCode: null });
}
