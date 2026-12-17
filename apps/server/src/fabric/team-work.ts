import { randomUUID } from "node:crypto";
import type { ToolCall } from "@terret/acf-agent";
import { type Actor, type OutboxEffect, type Result, type WorkSnapshot } from "@terret/acf-core";
import { captureCheckpoint, changedPaths, treeHash } from "@terret/git";
import { ErrorCode, RpcError, TeamSubmission, type ParamsOf, type TeamTask } from "@terret/protocol";
import type { Repos } from "@terret/store";
import type { Submission, SubmissionScope } from "./attribution.ts";
import type { Baseline, Revisions } from "./revisions.ts";
import { value, type LiveTeam } from "./live-team.ts";
import { readTask, TaskWorktrees, WorkspaceNeeded } from "./task-worktrees.ts";

import type { ToolCallOptions } from "./team-turns.ts";

type Context = { task: TeamTask; claimedAt: number; baseAt: number | null; assignment: number | null;
  origin: { agent: string; turnId: string | null; at: number } | null;
  parent: Submission["parent"] | null; familyClaims: Submission["familyClaims"] };
type Args = Record<string, unknown>;
const host = { kind: "host" } as const;
const unique = (paths: string[]) => [...new Set(paths)].sort();

function overlaps(scope: SubmissionScope): WorkSnapshot["overlaps"] {
  return (["certain", "possible"] as const).flatMap(certainty =>
    scope.overlaps[certainty].map(o => ({ agent: o.sessionId, path: o.path, certainty })));
}

/** Git is asynchronous. Serialize work preparation per team so two finishing chunks see each other. */
export class TeamWork {
  private readonly repos: Repos;
  private readonly revisions: Revisions;
  private readonly folders: TaskWorktrees;
  constructor(repos: Repos, revisions: Revisions, folders: TaskWorktrees) {
    this.repos = repos;
    this.revisions = revisions;
    this.folders = folders;
  }
  private readonly pending = new Map<string, Promise<void>>();

  run<T>(team: LiveTeam, work: () => T | Promise<T>): Promise<T> {
    const result = (this.pending.get(team.id) ?? Promise.resolve()).then(async () => {
      let result: T;
      try { result = await work(); }
      catch (err) {
        if (!(err instanceof WorkspaceNeeded)) throw err;
        await this.folders.create(team, err);
        result = await work();
      }
      return result;
    });
    const settled = result.then(() => {}, () => {});
    this.pending.set(team.id, settled);
    void settled.then(() => { if (this.pending.get(team.id) === settled) this.pending.delete(team.id); });
    return result;
  }
  settled(teamId: string) { return this.pending.get(teamId); }

  private cwd(agent: string) {
    const session = this.repos.sessions.getSession(agent);
    if (!session) throw new RpcError(ErrorCode.NotFound, "The submission's session is unavailable.");
    return session.cwd;
  }
  private context(team: LiveTeam, agent: string, kind: string, id: string): Context {
    return value(team.kernel.dispatch({ actor: host, op: "host.workContext", args: { agent, kind, id } })) as Context;
  }
  submission(team: LiveTeam, id: string, actor: Actor = host) {
    return TeamSubmission.parse(value(team.kernel.dispatch({ actor, op: "submissions.get", args: { id } })));
  }
  async diff(team: LiveTeam, id: string, file?: string, actor: Actor = host) {
    const s = this.submission(team, id, actor);
    if (!s.revisionId) throw new RpcError(ErrorCode.InvalidParams, "This text-only submission has no revision diff.");
    const task = readTask(team, s.task);
    return this.revisions.diff(task.workspace === "worktree" ? this.folders.project(team.id) : this.cwd(s.author), s.revisionId, file);
  }
  acceptanceDiff(team: LiveTeam, id: string, acceptance: NonNullable<ParamsOf<"team.revisionDiff">["acceptance"]>, file?: string) {
    const candidate = value(team.kernel.dispatch({ actor: host, op: "host.acceptanceCandidate",
      args: { id: acceptance.taskId, tree: acceptance.tree, submissionId: id } })) as { revisionId: string; reviewedTree: string };
    const submission = this.submission(team, id);
    const task = readTask(team, submission.task);
    const cwd = task.workspace === "worktree" ? this.folders.project(team.id) : this.cwd(submission.author);
    return this.revisions.diff(cwd, candidate.revisionId, file, candidate.reviewedTree);
  }

  async acceptance(team: LiveTeam, request: Extract<OutboxEffect, { kind: "work.acceptanceRequested" }>["payload"]) {
    await this.run(team, async () => {
      const t = readTask(team, request.taskId);
      if (t.state !== "complete" || t.submission?.id !== request.submissionId) return;
      const cwd = this.folders.folder(team.id, t) ?? this.cwd(t.submission.author);
      const snapshot = await this.revisions.acceptance(cwd, team.id, request.requestId, request.revisions, request.files);
      if (!snapshot) throw new Error("The folder for the acceptance check is unavailable.");
      const result = team.host.acceptanceChecked(request.taskId, request.requestId, snapshot);
      if (!result.ok && result.error.code !== "stale_acceptance") value(result);
    });
  }

  async bindAssignment(team: LiveTeam, agent: string, turnId: string | null, task: string, notice: number) {
    const ctx = this.context(team, agent, "task", task);
    const first = ctx.assignment === notice && ctx.task.baseline === null;
    const base = first ? await this.revisions.baseline(this.cwd(agent), team.id, task,
      { kind: "assignment", sessionId: agent, turnId, startedAt: ctx.origin?.at ?? ctx.claimedAt }) : null;
    value(team.kernel.dispatch({ actor: host, op: "host.assignmentBaseline",
      args: { id: task, notice, agent, turnId, commit: base?.commit ?? null, at: base?.at ?? 0 } }));
    return base;
  }

  private async baseline(team: LiveTeam, ctx: Context, cwd: string): Promise<Baseline | null> {
    const { task } = ctx;
    const base = task.baseline && ctx.baseAt !== null ? { commit: task.baseline, at: ctx.baseAt } : null;
    if (task.baselineSubmission) return this.revisions.baseline(cwd, team.id, task.id, { kind: "corrective", lastReviewed: base });
    if (base) return base;
    if (ctx.assignment !== null) {
      const turn = this.repos.teamDeliveries.assignmentTurn(team.id, ctx.assignment);
      // Before the notice arrives, the original assignee's ownership time bounds the fallback.
      const agent = turn?.sessionId ?? ctx.origin?.agent;
      return agent ? this.bindAssignment(team, agent, turn?.turnId ?? null, task.id, ctx.assignment) : null;
    }
    if (!ctx.origin) return null;
    const { agent, turnId, at } = ctx.origin;
    return this.revisions.baseline(this.cwd(agent), team.id, task.id, { kind: "claim", sessionId: agent, turnId, startedAt: at });
  }

  async call(team: LiveTeam, agent: string, { op, args }: ToolCall, options: ToolCallOptions): Promise<Result<unknown>> {
    const { turnId } = options;
    const actor = { kind: "agent", id: agent } as const;
    const dispatch = (args: Args) => team.dispatch({ actor, op, args, key: options.key });
    try {
      if (this.repos.teams.group(agent)?.teamId !== team.id) throw new Error("This team membership has ended.");
      if (op === "work.checkout") {
        const checkout = await this.folders.checkoutReview(team, args.id as string, agent);
        return { ok: true, value: { ...checkout, access: "from your next turn" } };
      }
      if (op === "work.diff") return { ok: true, value: await this.diff(team, args.id as string, args.file as string | undefined, actor) };
      if (typeof args.id !== "string" || !["task", "chunk", "review"].includes(String(args.kind))) return dispatch(args);
      const ctx = this.context(team, agent, args.kind === "review" && op === "claim" ? "task" : String(args.kind), args.id);
      if (ctx.task.deliver && args.kind === "task" && op === "submit" && (!Array.isArray(args.files) || !args.files.length)) {
        return dispatch({ ...args, turnId });
      }
      const cwd = this.folders.folder(team.id, ctx.task) ?? this.cwd(agent);
      if (op === "claim") {
        const needsBase = !ctx.task.deliver && ctx.task.workspace !== "worktree" && args.kind === "task" && !ctx.task.implementors.length && !ctx.task.parent && !ctx.task.baseline && ctx.assignment === null;
        const baseline = needsBase ? await this.revisions.baseline(cwd, team.id, ctx.task.id,
          { kind: "claim", sessionId: agent, turnId: turnId ?? null, startedAt: Date.now(), deferUnconfirmed: true }) : null;
        const claimed = dispatch({ ...args, turnId, ...baseline && { baseline } });
        const folder = this.folders.folder(team.id, ctx.task);
        if (folder && args.kind !== "review" && claimed.ok && readTask(team, ctx.task.id).implementors.includes(agent)) {
          return { ok: true, value: { ...claimed.value as object, folder, access: "from your next turn" } };
        }
        return claimed;
      }
      if (args.kind === "review") {
        const review = ctx.task.reviews.find(r => r.id === args.id);
        if (!review || review.reviewer !== agent) return dispatch(args);
        const s = this.submission(team, review.submissionId);
        const detached = this.folders.reviewFolder(team.id, review.id, agent);
        const checksState = detached && s.revisionId ? await this.detachedChecks(detached, s.revisionId, s.files) :
          turnId ? await this.reviewerChecks(this.cwd(agent), agent, turnId, s) : undefined;
        return dispatch({ ...args, checksState });
      }
      const chunk = ctx.task.chunks.find(c => c.id === args.id);
      if (!ctx.task.implementors.includes(agent) || (chunk && chunk.owner !== agent) ||
          (args.files !== undefined && (!Array.isArray(args.files) || !args.files.every(p => typeof p === "string" && p.trim()))) ||
          (args.text !== undefined && typeof args.text !== "string")) return dispatch(args);
      const base = await this.baseline(team, ctx, cwd);
      const source: Submission = { sessionId: agent, turnId: turnId ?? "", declared: (args.files ?? []) as string[],
        claimedAt: ctx.claimedAt, parent: ctx.parent ?? undefined, familyClaims: ctx.familyClaims };
      return await this.submit(team, ctx.task, args, source, cwd, base, dispatch);
    } catch (err) {
      if (err instanceof WorkspaceNeeded) throw err;
      return { ok: false, error: { code: "work_unavailable", message: err instanceof Error ? err.message : String(err) } };
    }
  }

  async detachedChecks(folder: string, revision: string, files: string[]) {
    const current = await captureCheckpoint(folder);
    const changes = await changedPaths(folder, revision, current);
    return { tree: await treeHash(folder, current), otherChangedFiles: changes.filter(p => !files.includes(p)) };
  }
  private async reviewerChecks(cwd: string, agent: string, turn: string, s: TeamSubmission) {
    const checks = s.revisionId && await this.revisions.checksState(cwd, agent, turn, s.revisionId, s.files);
    return checks ? { tree: await treeHash(cwd, checks.before), otherChangedFiles: checks.files } : undefined;
  }

  private async submit(team: LiveTeam, task: TeamTask, args: Args, source: Submission, cwd: string, base: Baseline | null,
    dispatch: (args: Args) => Result) {
    const submissionId = randomUUID();
    const pins = new Map<string, string>();
    try {
      const captured = base && await this.revisions.snapshot(cwd, team.id, submissionId, base, source);
      const snapshot = captured ? { revisionId: captured.revisionId, tree: captured.tree, files: captured.files,
        undeclared: captured.undeclared, suggestions: captured.suggestions, beforeClaim: captured.beforeClaim,
        overlaps: overlaps(captured), unknownOverlaps: captured.overlaps.unknown } : undefined;
      if (snapshot) pins.set(submissionId, snapshot.revisionId);
      let finalTask;
      if (args.kind === "chunk" && task.chunks.every(c => c.id === args.id || c.submissionId)) {
        const chunks = task.chunks.map(c => c.id === args.id ? { text: String(args.text ?? ""), files: snapshot?.files ?? [...source.declared],
          declared: [...source.declared], undeclared: snapshot?.undeclared ?? [], suggestions: snapshot?.suggestions ?? [],
          beforeClaim: snapshot?.beforeClaim ?? [] } : this.submission(team, c.submissionId!));
        const finalId = randomUUID();
        const union = base && await this.revisions.snapshotTask(cwd, team.id, finalId, base, chunks, source);
        if (union) pins.set(finalId, union.revisionId);
        const declared = new Set(chunks.flatMap(c => c.files.filter(f => !c.undeclared.includes(f))));
        const files = unique(chunks.flatMap(c => c.declared));
        const finalSnapshot: WorkSnapshot | undefined = union ? { revisionId: union.revisionId, tree: union.tree, files: union.files,
          undeclared: union.files.filter(f => !declared.has(f)), overlaps: overlaps(union.attribution), unknownOverlaps: union.attribution.overlaps.unknown,
          suggestions: unique([...chunks.flatMap(c => c.suggestions), ...union.attribution.suggestions]).filter(f => !union.files.includes(f)),
          beforeClaim: unique(chunks.flatMap(c => c.beforeClaim)) } : undefined;
        finalTask = { submissionId: finalId, turnId: source.turnId, files, text: chunks.map((c, i) => task.chunks[i]!.title + (c.text ? ": " + c.text : "")).join("\n"), snapshot: finalSnapshot };
      }
      const result = dispatch({ ...args, submissionId, turnId: source.turnId, snapshot, finalTask, ...!task.baseline && { baseline: base } });
      if (result.ok) {
        const saved = result.value as { id: string; taskSubmissionId?: string };
        pins.delete(saved.id);
        if (saved.taskSubmissionId) pins.delete(saved.taskSubmissionId);
      }
      return result;
    } finally {
      // Refusals and same-content retries never retain speculative submission refs.
      for (const [id, commit] of pins) await this.revisions.discardSnapshot(cwd, team.id, id, commit);
    }
  }
}
