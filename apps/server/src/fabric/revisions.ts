import { captureScoped, changedPaths, composeAcceptance, deleteRef, diffFileChanges, diffFilePatch, relativeGitPath, resolveCommit, updateRef } from "@terret/git";
import { ErrorCode, RpcError } from "@terret/protocol";
import type { Repos, TeamMemberRow } from "@terret/store";
import type { Checkpointer } from "../checkpoints.ts";
import { fileKey, submissionEvidence, type Submission } from "./attribution.ts";

export type Baseline = { commit: string; at: number };
export type BaselineSource =
  | { kind: "claim" | "assignment"; sessionId: string; turnId: string | null; startedAt?: number; deferUnconfirmed?: boolean }
  | { kind: "corrective"; lastReviewed: Baseline | null };

function teamRef(team: string, kind: "base" | "rev" | "join" | "accepted", id: string) {
  if ([team, id].some(part => !part || /[/\\\0]/.test(part))) throw new Error("Invalid team ref component");
  return `refs/terret/team/${team}/${kind}/${id}`;
}

function joinRef(member: TeamMemberRow) {
  return teamRef(member.teamId, "join", member.sessionId) + "/" + member.joinedAt;
}

function turnBaselines(repos: Repos, source: BaselineSource, cwd?: string): Baseline[] {
  if (source.kind === "corrective") return source.lastReviewed ? [source.lastReviewed] : [];
  // For an assignment the caller supplies the notice's delivery turn, including a steer into an existing turn.
  const { sessionId, turnId } = source;
  const turn = turnId === null ? undefined : repos.checkpoints.getCheckpoint(sessionId, turnId);
  const bases: Baseline[] = [];
  if (turn?.beforePretaken && (!cwd || !turn.cwd || fileKey(cwd, turn.cwd) === fileKey(cwd, cwd)) && repos.queue.hasTurnDispatch(sessionId, turn.turnId)) bases.push({ commit: turn.before, at: turn.startedAt ?? 0 });
  const previous = repos.checkpoints.previousCheckpoint(sessionId, turnId, source.startedAt, cwd);
  if (previous?.after) bases.push({ commit: previous.after, at: previous.endedAt ?? 0 });
  return bases;
}

/** The host calls these before dispatching work to the synchronous kernel. A missing baseline means text-only. */
export class Revisions {
  private readonly repos: Repos;
  private readonly checkpoints: Checkpointer;
  constructor(repos: Repos, checkpoints: Checkpointer) {
    this.repos = repos;
    this.checkpoints = checkpoints;
  }

  /** A new member can get an autonomous first turn with no eligible turn checkpoint yet. */
  async captureJoin(cwd: string, member: TeamMemberRow): Promise<void> {
    if (!this.repos.checkpoints.previousCheckpoint(member.sessionId, null, member.joinedAt)?.after) {
      const commit = await this.checkpoints.snapshot(member.sessionId, cwd, joinRef(member));
      if (!commit) this.checkpoints.forget(cwd);
    }
  }

  async baseline(cwd: string, team: string, task: string, source: BaselineSource): Promise<Baseline | null> {
    if (source.kind !== "corrective") {
      await this.checkpoints.settled(source.sessionId);
      if (source.deferUnconfirmed && this.checkpoints.awaitingEcho(source.sessionId, source.turnId)) return null;
    }
    const bases = turnBaselines(this.repos, source, cwd);
    if (source.kind !== "corrective") {
      const member = this.repos.teams.getTeamMember(source.sessionId);
      if (member?.teamId === team && (source.startedAt === undefined || member.joinedAt <= source.startedAt)) {
        bases.push({ commit: joinRef(member), at: member.joinedAt });
      }
    }
    return this.checkpoints.inRepo(cwd, async () => {
      for (const base of bases) {
        const commit = await resolveCommit(cwd, base.commit);
        if (commit) {
          await updateRef(cwd, teamRef(team, "base", task), commit);
          return { commit, at: base.at };
        }
      }
      return null;
    });
  }

  async snapshot(cwd: string, team: string, submissionId: string, base: Baseline, submission: Submission) {
    await this.checkpoints.settled(submission.sessionId);
    return this.checkpoints.inRepo(cwd, async () => {
      const evidence = await submissionEvidence(this.repos, cwd, base.at, submission);
      const captured = await captureScoped(cwd, base.commit, evidence.paths, teamRef(team, "rev", submissionId));
      const prior = new Set(this.repos.checkpoints.pathsBeforeClaim(submission.sessionId, submission.claimedAt, cwd).map(p => fileKey(cwd, p)));
      const beforeClaim = captured.files.filter(f => prior.has(fileKey(captured.root, f)));
      return { revisionId: captured.commit, tree: captured.tree, ignored: captured.ignored, directories: captured.directories, beforeClaim, ...evidence.report(captured) };
    });
  }

  /** The last chunk submits a fresh task tree over all chunk scopes in the shared folder. */
  async snapshotTask(cwd: string, team: string, submissionId: string, base: Baseline, chunks: readonly { files: readonly string[] }[], submission: Submission) {
    return this.checkpoints.inRepo(cwd, async ({ root }) => {
      const evidence = await submissionEvidence(this.repos, cwd, base.at, submission);
      const captured = await captureScoped(root, base.commit, chunks.flatMap(c => c.files), teamRef(team, "rev", submissionId));
      return { revisionId: captured.commit, tree: captured.tree, files: captured.files, ignored: captured.ignored,
        attribution: evidence.report(captured) };
    });
  }

  acceptance(cwd: string, team: string, request: string, [initial, ...fixes]: readonly [string, ...string[]], files: readonly string[]) {
    return this.checkpoints.inRepo(cwd, ({ root }) =>
      composeAcceptance(root, initial, fixes, files, teamRef(team, "accepted", request), "Terret task acceptance " + request));
  }

  discardSnapshot(cwd: string, team: string, id: string, commit: string) {
    return this.checkpoints.inRepo(cwd, () => deleteRef(cwd, teamRef(team, "rev", id), commit));
  }

  /** A scoped commit's sole parent is its immutable baseline, even after the task is reopened. */
  async diff(cwd: string, revision: string, file?: string, before = revision + "^") {
    const info = await this.checkpoints.repo(cwd);
    if (!info) throw new RpcError(ErrorCode.NotFound, "The revision's folder is unavailable.");
    const files = await diffFileChanges(info.root, before, revision);
    if (file === undefined) return { files };
    const entry = files.find(f => f.path === file || f.movePath === file);
    if (!entry) throw new RpcError(ErrorCode.NotFound, "Choose a file from this revision's diff.");
    const diff = await diffFilePatch(info.root, before, revision, entry);
    return { files: [entry], change: { ...entry, diff } };
  }

  async checksState(cwd: string, reviewer: string, turnId: string, revision: string, files: readonly string[]) {
    await this.checkpoints.settled(reviewer);
    const before = this.repos.checkpoints.getCheckpoint(reviewer, turnId)?.before;
    const info = await this.checkpoints.repo(cwd);
    if (!before || !info) return null;
    const scope = new Set(files.map(f => fileKey(info.root, f)));
    const other = (await changedPaths(info.root, revision, before))
      .filter(p => !scope.has(fileKey(info.root, p))).map(p => relativeGitPath(info.root, info.root, p));
    return { before, files: [...new Set(other)].sort() };
  }
}
