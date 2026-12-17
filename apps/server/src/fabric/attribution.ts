import { folderKey, insideFolder } from "@terret/platform";
import { resolve, sep } from "node:path";
import { relativeGitPath, workingChangedPaths, type resolveScope } from "@terret/git";
import type { FileChange, Item } from "@terret/protocol";
import type { EditRecord, Repos, TurnFiles } from "@terret/store";

export type Submission = {
  sessionId: string;
  /** The turn submitting now can still have shell edits absent from its stored diff. */
  turnId: string;
  claimedAt: number;
  declared: readonly string[];
  /** A corrective child can extend its parent's reviewed scope. Paths here are repo-relative. */
  parent?: { claimedAt: number; files: readonly string[] };
  /** Active parent and corrective claims, newest first, with their previously declared paths. */
  familyClaims?: { current: boolean; claimedAt: number; declared: string[] }[];
};
export type Overlap = { sessionId: string; path: string };
export type SubmissionScope = {
  files: string[]; undeclared: string[]; suggestions: string[];
  overlaps: { certain: Overlap[]; possible: Overlap[]; unknown: { sessionId: string; turnId: string }[] };
};

export function changePaths(changes: readonly Pick<FileChange, "path" | "movePath">[]): string[] {
  return changes.flatMap(f => f.movePath ? [f.path, f.movePath] : [f.path]);
}

export function recordEdit(repos: Repos, cwd: string, sessionId: string, turnId: string, itemId: string, changes: FileChange[], at = Date.now(), sessionCwd = cwd) {
  const inside: string[] = [], outside: string[] = [];
  for (const name of changePaths(changes)) {
    // Granting an additional root doesn't change the process's working directory.
    const path = resolve(sessionCwd, name);
    (insideFolder(cwd, path) ? inside : outside).push(path);
  }
  if (inside.length) repos.checkpoints.recordTeamEdits(sessionId, turnId, itemId, inside, at, cwd);
  // Absolute receipts from the main copy still belong to the session's original checkout.
  if (outside.length) repos.checkpoints.recordTeamEdits(sessionId, turnId, itemId, outside, at);
}

/** Persist a completed edit and its independent attribution in the same transaction. */
export function persistItem(repos: Repos, cwd: string, sessionId: string, item: Item, teamCompletion: boolean, sessionCwd = cwd): void {
  const save = () => repos.items.upsertItem(sessionId, item.id, item.turnId, item);
  const { turnId } = item;
  if (!teamCompletion || !turnId || item.kind !== "tool" || item.tool !== "edit" || item.status !== "completed") return save();
  repos.transaction(() => {
    save();
    recordEdit(repos, cwd, sessionId, turnId, item.id, item.changes, item.completedAt ?? Date.now(), sessionCwd);
  });
}

export const fileKey = (cwd: string, path: string) => folderKey(resolve(cwd, path));
const inInterval = (edit: EditRecord, turn: TurnFiles) => turn.startedAt !== null && turn.endedAt !== null &&
  edit.at >= turn.startedAt && edit.at <= turn.endedAt;

/** Read the same evidence for a scope preview and a pinned submission. */
export async function submissionEvidence(repos: Repos, cwd: string, baselineAt: number, submission: Submission) {
  const { sessionId, claimedAt, declared, parent } = submission;
  const since = Math.min(baselineAt, claimedAt, parent?.claimedAt ?? baselineAt);
  const current = repos.checkpoints.getCheckpoint(sessionId, submission.turnId);
  let openTurn: TurnFiles | undefined;
  if (current && !current.after && (!current.cwd || fileKey(cwd, current.cwd) === fileKey(cwd, cwd))) {
    const names = await workingChangedPaths(cwd, current.before);
    openTurn = {
      sessionId, turnId: current.turnId, startedAt: current.startedAt, endedAt: Date.now(), overlapUnknown: false,
      files: names.map(path => ({ path, movePath: null })),
    };
  }
  const turns = repos.checkpoints.turnFilesInFolder(cwd, since);
  if (openTurn && !turns.some(t => t.sessionId === sessionId && t.turnId === submission.turnId)) turns.push(openTurn);
  // An overlapping turn may have started before the baseline. Its entire interval matters to the noise filter.
  const earliest = turns.reduce((at, t) => Math.min(at, t.startedAt ?? at), since);
  const edits = repos.checkpoints.editsInFolder(cwd, earliest);
  const byPath = new Map<string, EditRecord[]>();
  for (const e of edits) {
    const k = fileKey(cwd, e.path);
    const list = byPath.get(k);
    if (list) list.push(e);
    else byPath.set(k, [e]);
  }
  const claims = submission.familyClaims?.map(c => ({ ...c, paths: c.declared.map(p => fileKey(cwd, p)) })) ?? [];
  const explicit = declared.map(p => fileKey(cwd, p));
  const covers = (paths: string[], key: string) => paths.some(p => p === key || key.startsWith(p.endsWith(sep) ? p : p + sep));
  function belongsHere(path: string, at: number): boolean {
    if (!claims.length) return true;
    const key = fileKey(cwd, path);
    if (covers(explicit, key)) return true;
    const owner = claims.find(c => c.claimedAt <= at && covers(c.paths, key)) ?? claims.find(c => c.claimedAt <= at);
    return !owner || owner.current;
  }
  const own = edits.filter(e => e.sessionId === sessionId && e.at >= claimedAt && belongsHere(e.path, e.at));
  const paths = [...new Set([...declared, ...own.map(e => e.path)])];

  function report(scope: Awaited<ReturnType<typeof resolveScope>>): SubmissionScope {
    const files = new Map(scope.files.map(f => [fileKey(scope.root, f), f]));
    const declaredFiles = new Set(declared.flatMap(p => scope.entries.get(p) ?? []));
    const parentFiles = new Set(parent?.files.map(p => fileKey(scope.root, p)));
    const cutoff = (k: string) => parent && !parentFiles.has(k) ? Math.min(parent.claimedAt, baselineAt) : baselineAt;
    const firstOverlap = [...files.keys()].reduce((at, k) => Math.min(at, cutoff(k)), baselineAt);
    const suggestions = new Set<string>();
    const certain = new Map<string, Overlap>(), possible = new Map<string, Overlap>();
    const unknown: SubmissionScope["overlaps"]["unknown"] = [];
    for (const [k, path] of files) {
      for (const e of byPath.get(k) ?? []) {
        if (e.sessionId !== sessionId && e.at >= cutoff(k)) certain.set(e.sessionId + "\0" + k, { sessionId: e.sessionId, path });
      }
    }
    for (const turn of turns) {
      const mine = turn.sessionId === sessionId;
      if (mine && (turn.endedAt === null || turn.endedAt < claimedAt)) continue;
      if (!mine && turn.overlapUnknown && (turn.endedAt === null || turn.endedAt >= firstOverlap)) {
        unknown.push({ sessionId: turn.sessionId, turnId: turn.turnId });
      }
      for (const name of changePaths(turn.files)) {
        const k = fileKey(cwd, name);
        const path = files.get(k);
        const during = byPath.get(k) ?? [];
        if (mine) {
          if (!path && belongsHere(name, turn.endedAt!) && !during.some(e => e.sessionId !== sessionId && inInterval(e, turn))) {
            suggestions.add(relativeGitPath(scope.root, cwd, name));
          }
        } else if (path && (turn.endedAt === null || turn.endedAt >= cutoff(k))) {
          const id = turn.sessionId + "\0" + k;
          if (!certain.has(id) && !during.some(e => e.sessionId === sessionId && inInterval(e, turn))) {
            possible.set(id, { sessionId: turn.sessionId, path });
          }
        }
      }
    }
    const sorted = (rows: Map<string, Overlap>) => [...rows.values()].sort((a, b) => a.path.localeCompare(b.path) || a.sessionId.localeCompare(b.sessionId));
    return {
      files: scope.files, undeclared: scope.files.filter(f => !declaredFiles.has(f)), suggestions: [...suggestions].sort(),
      overlaps: { certain: sorted(certain), possible: sorted(possible), unknown },
    };
  }
  return { paths, report };
}
