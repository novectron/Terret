import { relativePath } from "@terret/platform";
import { resolve, sep } from "node:path";
import { captureCheckpoint, captureScoped, changedPaths, relativeGitPath } from "@terret/git";
import type { Repos } from "@terret/store";
import type { Checkpointer } from "../checkpoints.ts";
import type { Logger } from "../log.ts";
import type { LiveTeam } from "./live-team.ts";
import { readTask, type TaskWorktrees } from "./task-worktrees.ts";

type TurnFolder = { folder: string; main: string; task: string; team: string; expected: string[]; before: Promise<string | null>; at: number; reported: Set<string> };

/** Bind the physical checkout to the turn. Acceptance or reassignment can precede turn.completed. */
export class TaskFolderTurns {
  private readonly pending = new Map<string, { dispatch: string; folder: TurnFolder }>();
  private readonly turns = new Map<string, TurnFolder>();
  private readonly checkouts = new Map<string, string>();
  private readonly finishing = new Set<Promise<void>>();
  private readonly folders: TaskWorktrees;
  private readonly checkpoints: Checkpointer;
  private readonly repos: Repos;
  private readonly log: Logger;
  constructor(folders: TaskWorktrees, checkpoints: Checkpointer, repos: Repos, log: Logger) {
    this.folders = folders; this.checkpoints = checkpoints; this.repos = repos; this.log = log;
  }
  private context(team: LiveTeam, folder: string): TurnFolder | undefined {
    const task = this.folders.taskAt(team.id, folder);
    if (!task) return; // Review checkouts also have turn checkpoints, but no implementation scope.
    const main = this.folders.project(team.id);
    const expected = readTask(team, task).expectedPaths;
    return { team: team.id, task, folder, main, expected, at: Date.now(), reported: new Set(),
      before: this.checkpoints.inRepo(main, () => captureCheckpoint(main)).catch(err => {
        this.log.warn("main-copy checkpoint failed", { task, err: String(err) }); return null;
      }) };
  }
  async before(team: LiveTeam, agent: string, folder: string, dispatch: string) {
    const ctx = this.context(team, folder);
    if (ctx) { this.pending.set(agent, { dispatch, folder: ctx }); await ctx.before; }
  }
  start(team: LiveTeam, agent: string, turn: string, folder: string, dispatch?: string) {
    this.checkouts.set(agent + "/" + turn, folder);
    this.bind(team, agent, turn, folder, dispatch);
  }
  private bind(team: LiveTeam, agent: string, turn: string, folder: string, dispatch?: string) {
    const pending = this.pending.get(agent);
    this.pending.delete(agent);
    const ctx = pending?.dispatch === dispatch && pending?.folder.folder === folder ? pending.folder : this.context(team, folder);
    if (ctx) this.turns.set(agent + "/" + turn, ctx);
  }
  async claimed(team: LiveTeam, agent: string, turn: string, folder: string) {
    if (this.cwd(agent, turn) === folder) return;
    this.bind(team, agent, turn, folder);
    await Promise.all([this.turns.get(agent + "/" + turn)?.before, this.checkpoints.enterFolder(agent, turn, folder, team.id)]);
  }
  cwd(agent: string, turn: string) { return this.turns.get(agent + "/" + turn)?.folder ?? this.postingCwd(agent, turn); }
  postingCwd(agent: string, turn: string) { return this.checkouts.get(agent + "/" + turn); }
  ready(agent: string, turn: string) {
    return Promise.all([this.checkpoints.settled(agent), this.turns.get(agent + "/" + turn)?.before]);
  }
  async check(agent: string, turn: string, declared: readonly string[] = []) {
    const ctx = this.turns.get(agent + "/" + turn);
    if (!ctx) return;
    const before = await ctx.before;
    if (!before) return;
    const main = (await this.checkpoints.repo(ctx.main))!.root;
    const paths = ctx.expected.map(p => relativeGitPath(main, ctx.main, p));
    // The submission can declare more than the expected paths known when this turn started.
    for (const p of declared) {
      try { paths.push(relativeGitPath(main, ctx.main, p)); } catch { /* The submission reports invalid declarations. */ }
    }
    const end = paths.length ? (await captureScoped(main, before, paths)).commit : await captureCheckpoint(main);
    const edits = this.repos.checkpoints.editsInFolder(ctx.main, ctx.at).filter(e => e.sessionId === agent && e.turnId === turn)
      .map(e => relativePath(main, resolve(e.path)).split(sep).join("/"));
    const changed = await changedPaths(main, before, end, { paths });
    const found = [...changed, ...edits.filter(e => !paths.length || paths.some(p => p === "." || e === p || e.startsWith(p + "/")))];
    const count = ctx.reported.size;
    for (const path of found) ctx.reported.add(path);
    if (ctx.reported.size === count) return;
    const files = [...ctx.reported].sort();
    this.folders.alerts.put(ctx.team, ctx.task, agent, "main_copy",
      `The main copy changed during this task turn: ${files.join(", ")}. Work in ${ctx.folder}.`, { paths: files }, agent + "/" + turn);
  }
  finish(agent: string, turn: string) {
    const key = agent + "/" + turn;
    this.checkouts.delete(key);
    if (!this.turns.has(key)) return;
    const work = this.check(agent, turn).catch(err => this.log.warn("main-copy check failed", { agent, err: String(err) }))
      .finally(() => { this.turns.delete(key); this.finishing.delete(work); });
    this.finishing.add(work);
  }
  async settled() { await Promise.all(this.finishing); }
}
