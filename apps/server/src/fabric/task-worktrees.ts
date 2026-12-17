import { insideFolder, relativePath } from "@terret/platform";
import { existsSync, lstatSync, mkdirSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { WorkspaceRequest } from "@terret/acf-core";
import { BusyError } from "@terret/harness-api";
import { addBranchWorktree, addDetachedWorktree, addWorktree, captureCheckpoint, checkpointRemainder, checkoutCones, listWorktrees, mergeAccepted, MergeRefusal, planSparseCheckout, previewMerge, removeWorktree, repoInfo, resolveCommit, registeredWorktree } from "@terret/git";
import { ErrorCode, RpcError, type NeedsYouItem, type ParamsOf, type TeamTask } from "@terret/protocol";
import type { Repos } from "@terret/store";
import { value, type LiveTeam, type Notify } from "./live-team.ts";
import { WorktreeAlerts } from "./worktree-alerts.ts";

function checkoutRoot(folder: string): string | undefined {
  for (let dir = folder; ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) return dir;
    if (dirname(dir) === dir) return;
  }
}

type ReviewCheckout = ReturnType<Repos["worktrees"]["reviews"]>[number];

const host = { kind: "host" } as const;
export function readTask(team: LiveTeam, id: string) {
  return value(team.kernel.dispatch({ actor: host, op: "tasks.get", args: { id } })) as TeamTask;
}
/** Asking from inside a validated kernel mutation rolls it back; Git runs outside its transaction. */
export class WorkspaceNeeded extends Error {
  readonly request: WorkspaceRequest;
  readonly agent: string;
  constructor(request: WorkspaceRequest, agent: string) { super("Prepare task workspace"); this.request = request; this.agent = agent; }
}
const conflict = (message: string) => new RpcError(ErrorCode.Conflict, message);
const mergeFirst = (prerequisites: WorkspaceRequest["prerequisites"]) => "Merge " + prerequisites.map(p => p.title).join(" and ") + " first.";
const inUse = (err: unknown) => err instanceof BusyError || /EBUSY|EPERM|EACCES|in use|locked|permission denied|access is denied|failed to delete|unable to remove/i.test(String(err));

export class TaskWorktrees {
  readonly alerts: WorktreeAlerts;
  readonly dir: string;
  private readonly repos: Repos;
  private readonly release: (folder: string, review?: boolean) => Promise<void>;
  private readonly notify: Notify;
  private readonly wakeReviewer: (agent: string) => void;
  constructor(repos: Repos, dataDir: string, release: (folder: string, review?: boolean) => Promise<void>, notify: Notify, wakeReviewer: (agent: string) => void) {
    this.repos = repos;
    this.dir = resolve(dataDir, "worktrees");
    this.release = release;
    this.notify = notify;
    this.wakeReviewer = wakeReviewer;
    this.alerts = new WorktreeAlerts(repos.worktreeAlerts, notify);
  }
  project(team: string) { return this.repos.projects.getProject(this.repos.teams.getTeam(team)!.projectId)!.path; }
  private projectFolder(team: string, root: string) {
    const project = this.project(team);
    return join(root, relativePath(checkoutRoot(project) ?? project, project));
  }
  private async releaseCheckout(team: string, root: string, review?: boolean) {
    const cwd = this.projectFolder(team, root);
    await this.release(cwd, review);
    if (relativePath(root, cwd)) await this.release(root, review);
  }
  taskAt(team: string, folder: string) {
    const root = checkoutRoot(folder);
    if (root && insideFolder(this.dir, root)) return this.repos.worktrees.taskAt(team, relativePath(this.dir, root));
  }
  registeredRoot(team: string, folder: string) {
    const root = checkoutRoot(folder);
    if (!root || !insideFolder(this.dir, root) || relativePath(this.projectFolder(team, root), folder)) return;
    const path = relativePath(this.dir, root);
    const task = this.repos.worktrees.taskAt(team, path);
    if ((task && this.repos.worktrees.task(team, task)?.state === "ready") ||
        this.repos.worktrees.reviews(team).some(r => r.folder === path)) return root;
  }
  info(team: string, task: string) {
    const r = this.repos.worktrees.task(team, task);
    if (r) return { folder: this.projectFolder(team, join(this.dir, r.folder)), branch: r.branch, generation: r.generation, base: r.base, state: r.state, finalCheckpoint: r.finalCheckpoint };
  }
  describe(team: LiveTeam, task: string) {
    const tree = this.info(team.id, task);
    if (!tree) return;
    // The accepted submission is immutable even if its task has since been reopened.
    const baseTaskId = value(team.kernel.dispatch({ actor: host, op: "host.acceptedWorkTask", args: { revision: tree.base } })) as string | null;
    return { ...tree, baseTaskId };
  }
  folder(team: string, task: TeamTask) {
    const r = this.info(team, task.workspaceTaskId);
    return r?.state === "ready" ? r.folder : undefined;
  }
  active(team: LiveTeam, agent: string) {
    const reviews = this.repos.worktrees.selectedReviews(team.id, agent);
    for (const row of reviews) {
      if (this.currentReview(team, row.review, agent)) return this.projectFolder(team.id, join(this.dir, row.folder));
    }
    if (!this.repos.worktrees.hasReadyTask(team.id)) return;
    const id = value(team.kernel.dispatch({ actor: host, op: "host.workingTask", args: { agent } })) as string | null;
    const r = id && this.info(team.id, id);
    return r && r.state === "ready" ? r.folder : undefined;
  }
  prepare(team: string, request: WorkspaceRequest, agent: string) {
    if (request.workspace === "shared" && !request.prerequisites.length) return;
    const r = this.repos.worktrees.task(team, request.task);
    if (request.workspace === "worktree" && r?.state === "ready" && r.baseline) return { commit: r.baseline, at: r.createdAt };
    throw new WorkspaceNeeded(request, agent);
  }
  private request(team: LiveTeam, task: string) {
    return value(team.kernel.dispatch({ actor: host, op: "host.workspaceRequest", args: { id: task } })) as WorkspaceRequest;
  }
  private async plan(team: string, request: WorkspaceRequest) {
    const project = this.project(team);
    const repo = await repoInfo(project);
    const folder = join(this.dir, basename(repo?.root ?? project), "task-" + request.task.slice(0, 8));
    const { prerequisites } = request;
    const waiting = prerequisites.length > 0 && this.alerts.waiting(team, request.task);
    const denied = prerequisites.length > 1 || request.workspace === "shared" && prerequisites.length > 0 || waiting;
    const creating = this.repos.worktrees.task(team, request.task);
    const base = denied ? null : creating?.state === "creating" ? creating.base : prerequisites[0]?.revision ?? repo?.head ?? null;
    const sparse = repo && base ? await planSparseCheckout(repo.root, project, folder, base, request.expectedPaths) : null;
    const reason = denied ? mergeFirst(prerequisites)
      : !sparse ? "Task worktrees need a Git project with at least one commit."
      : sparse.pathLength >= 260 ? `Task path needs ${sparse.pathLength + 1} characters including the terminator (limit 260): ${sparse.longestPath}` : undefined;
    return { root: folder, folder: repo ? join(folder, relativePath(repo.root, project)) : folder,
      base, prerequisites, trackedBytes: sparse?.trackedBytes ?? null, diskNote: "plus dependencies" as const,
      longestPath: sparse?.longestPath ?? null, pathLength: sparse?.pathLength ?? null, allowed: !reason, reason, cones: sparse?.cones ?? null };
  }
  async estimate(team: LiveTeam, task: string) {
    // Preview the worktree alternative even when the current choice is shared.
    const { cones: _cones, root: _root, ...estimate } = await this.plan(team.id, { ...this.request(team, task), workspace: "worktree" });
    return estimate;
  }
  async create(team: LiveTeam, { request, agent }: WorkspaceNeeded) {
    const { task } = request, plan = await this.plan(team.id, request);
    if (plan.reason || !plan.base) {
      if (request.prerequisites.length && !plan.base) {
        this.alerts.put(team.id, task, agent, "merge_first", plan.reason!, {}, task, request.prerequisites.length > 1, { prerequisites: request.prerequisites });
      }
      throw conflict(plan.reason ?? "The task base is unavailable.");
    }
    const project = this.project(team.id);
    const previous = this.repos.worktrees.task(team.id, task);
    if (previous?.state === "removing") throw conflict("The previous task folder is being removed.");
    const continuing = previous?.state === "creating";
    const generation = continuing ? previous.generation : (previous?.generation ?? 0) + 1;
    const branch = `terret/task-${task.slice(0, 8)}-${generation}`;
    const folder = plan.root, base = continuing ? previous.base : plan.base;
    if (!continuing) {
      if (existsSync(folder)) throw conflict("The proposed task folder already exists: " + folder);
      this.repos.worktrees.beginTask(team.id, task, relativePath(this.dir, folder), branch, generation, base, Date.now());
    }
    if (existsSync(folder)) await this.verify(project, folder, branch);
    else if (continuing && await resolveCommit(project, "refs/heads/" + branch) === base) {
      await addBranchWorktree(project, folder, branch);
    } else await addWorktree(project, folder, branch, base, true);
    await checkoutCones(folder, plan.cones);
    mkdirSync(plan.folder, { recursive: true });
    // Run the project's setup hook here when Terret supports project setup hooks.
    const baseline = await captureCheckpoint(folder, `refs/terret/team/${team.id}/base/${task}`);
    this.repos.worktrees.readyTask(team.id, task, baseline);
    this.alerts.dismiss([team.id, "merge_first", task].join("/"));
  }
  private async verify(project: string, folder: string, branch: string | null) {
    const work = await registeredWorktree(project, folder, branch);
    if (!work) {
      throw conflict("The folder no longer contains its registered Terret worktree: " + folder);
    }
    return work;
  }
  private async finalCheckpoint(project: string, folder: string, branch: string | null, ref: string, lastIdentity: string | null) {
    const stat = lstatSync(folder, { bigint: true });
    const identity = stat.isDirectory() && stat.ino ? stat.dev + "/" + stat.ino : null;
    if (existsSync(join(folder, ".git"))) {
      await this.verify(project, folder, branch);
      return { commit: await captureCheckpoint(folder, ref), identity };
    }
    // Only recover a partially deleted folder if it is still the directory we checkpointed.
    if (!identity || identity !== lastIdentity) throw conflict("The registered worktree directory has been replaced. Recover its files before retrying.");
    return { commit: await checkpointRemainder(project, folder, ref), identity };
  }
  private accepted(team: LiveTeam, id: string, revision: string) {
    const task = readTask(team, id);
    if (task.parent || task.workspace !== "worktree" || task.state !== "complete" || revision !== task.acceptedRevision) {
      throw conflict("Choose the current accepted revision of a worktree task.");
    }
    return task;
  }
  async previewMerge(team: LiveTeam, id: string, revision: string) {
    this.accepted(team, id, revision);
    return previewMerge(this.project(team.id), revision).catch(mergeError);
  }
  async merge(team: LiveTeam, { taskId: id, revision, target }: ParamsOf<"team.mergeAcceptedRevision">) {
    if (this.accepted(team, id, revision).mergedRevision !== revision) {
      await mergeAccepted(this.project(team.id), revision, target).catch(mergeError);
      value(team.dispatch({ actor: host, op: "host.revisionMerged", args: { id, revision } }));
    }
    this.needs(team, true);
    return { revision };
  }
  needs(team: LiveTeam, merged = false): NeedsYouItem[] {
    return this.alerts.list(team.id).flatMap(alert => {
      if (alert.kind !== "merge_first") return [alert];
      const request = value(team.kernel.dispatch({ actor: host, op: "host.workspaceWait", args: { id: alert.taskId } })) as WorkspaceRequest | null;
      if (request?.prerequisites.length && (request.workspace === "shared" || request.prerequisites.length > 1 ||
          this.alerts.waiting(team.id, request.task))) {
        return [{ ...alert, summary: mergeFirst(request.prerequisites), prerequisites: request.prerequisites }];
      }
      this.alerts.dismiss(alert.id);
      if (merged && request && alert.sessionId) {
        value(team.dispatch({ actor: host, op: "host.workspaceReady", args: { id: request.task, agent: alert.sessionId } }));
      }
      return [];
    });
  }

  async remove(team: LiveTeam, id: string) {
    const r = this.repos.worktrees.task(team.id, id), task = readTask(team, id);
    if (!r || task.parent) throw conflict("This task has no folder to remove.");
    if (r.state === "removed") return { state: r.state, finalCheckpoint: r.finalCheckpoint };
    if (r.state !== "removing" && task.state !== "dismissed" && (!task.acceptedRevision || task.mergedRevision !== task.acceptedRevision)) {
      throw conflict("Accept and merge the task revision before removing its folder.");
    }
    const project = this.project(team.id), folder = join(this.dir, r.folder);
    const ref = `refs/terret/team/${team.id}/final/${id}/${r.generation}`;
    let identity = r.folderIdentity;
    const save = async () => {
      const saved = await this.finalCheckpoint(project, folder, r.branch, ref, identity);
      identity = saved.identity;
      this.repos.worktrees.checkpointTask(team.id, id, saved.commit, identity);
      return saved.commit;
    };
    if (r.state === "creating" && !lstatSync(folder, { throwIfNoEntry: false })) {
      const registered = (await listWorktrees(project)).some(wt => !relativePath(folder, wt.path));
      if (!registered) {
        this.repos.worktrees.setTaskRemovalState(team.id, id, "removed");
        this.notify("team.updated", { teamId: team.id });
        return { state: "removed" as const, finalCheckpoint: null };
      }
    }
    let commit = r.finalCheckpoint;
    this.repos.worktrees.setTaskRemovalState(team.id, id, "removing");
    try {
      if (existsSync(folder)) commit = await save();
      if (!commit) throw conflict("The final checkpoint is unavailable. Restore the registered task folder and retry.");
      await this.releaseCheckout(team.id, folder);
      // A running process or editor could have written again since the first attempt.
      if (existsSync(folder)) commit = await save();
      await removeWorktree(project, folder, { checkpointedTask: true });
      this.repos.worktrees.setTaskRemovalState(team.id, id, "removed");
      return { state: "removed" as const, finalCheckpoint: commit };
    } catch (err) {
      if (!inUse(err)) throw err;
      return { state: "removing" as const, message: "Folder in use. Close it and choose Remove now.", finalCheckpoint: commit };
    } finally { this.notify("team.updated", { teamId: team.id }); }
  }
  async recover(team: LiveTeam) {
    for (const task of this.repos.worktrees.removingTasks(team.id)) {
      await this.remove(team, task);
    }
  }
  async checkoutReview(team: LiveTeam, id: string, agent?: string) {
    const ctx = value(team.kernel.dispatch({ actor: host, op: "host.workContext", args: { kind: "review", id, agent: agent ?? "user" } })) as { task: TeamTask };
    const review = ctx.task.reviews.find(r => r.id === id);
    if (!review || review.state !== "claimed" || review.stale || (agent !== undefined && review.reviewer !== agent)) throw conflict("Choose a current claimed review.");
    const s = value(team.kernel.dispatch({ actor: host, op: "submissions.get", args: { id: review.submissionId } })) as { revisionId: string | null };
    if (!s.revisionId) throw conflict("A text-only submission has no checkout.");
    const project = this.project(team.id), repo = await repoInfo(project);
    if (!repo) throw conflict("The review repository is unavailable.");
    const name = join(basename(repo.root), "review-" + review.id.slice(0, 8)), folder = join(this.dir, name);
    const previousCheckout = this.repos.worktrees.reviews(team.id).find(row => row.review === id);
    if (previousCheckout && previousCheckout.reviewer !== review.reviewer) {
      try { await this.removeReview(team, previousCheckout); }
      catch (err) {
        if (!inUse(err)) throw err;
        throw conflict("The previous reviewer is still using this checkout. Retry when it is idle.");
      }
    }
    if (!previousCheckout || previousCheckout.reviewer !== review.reviewer) {
      if (existsSync(folder)) throw conflict("The proposed review folder already exists.");
      this.repos.worktrees.beginReview(team.id, id, ctx.task.id, review.reviewer, name);
    }
    if (!existsSync(folder)) {
      await addDetachedWorktree(project, folder, s.revisionId);
      await checkoutCones(folder, null);
    }
    if ((await this.verify(project, folder, null)).head !== s.revisionId) throw conflict("The review checkout has moved off its reviewed revision.");
    const cwd = this.projectFolder(team.id, folder);
    mkdirSync(cwd, { recursive: true });
    const previous = review.reviewer && this.active(team, review.reviewer);
    this.repos.worktrees.selectReview(team.id, id, Date.now());
    if (review.reviewer && previous !== cwd) this.wakeReviewer(review.reviewer);
    this.notify("team.updated", { teamId: team.id });
    return { folder: cwd, revision: s.revisionId };
  }
  reviewFolder(team: string, id: string, reviewer: string | null) {
    const selected = this.repos.worktrees.selectedReviewFolder(team, id);
    const folder = selected && this.repos.worktrees.reviews(team).some(row => row.review === id && row.reviewer === reviewer) ? selected : undefined;
    return folder === undefined ? undefined : this.projectFolder(team, join(this.dir, folder));
  }

  private currentReview(team: LiveTeam, id: string, reviewer: string | null) {
    return value(team.kernel.dispatch({ actor: host, op: "host.reviewCheckoutCurrent", args: { id, reviewer } })) === true;
  }

  private async removeReview(team: LiveTeam, row: ReviewCheckout) {
    const folder = join(this.dir, row.folder), project = this.project(team.id);
    if (existsSync(folder)) {
      await this.releaseCheckout(team.id, folder, true);
      const saved = await this.finalCheckpoint(project, folder, null, `refs/terret/team/${team.id}/checks/${row.review}`, row.folderIdentity);
      this.repos.worktrees.saveReviewIdentity(team.id, row.review, saved.identity);
      await removeWorktree(project, folder, { checkpointedTask: true });
    }
    this.repos.worktrees.deleteReview(team.id, row.review);
    this.notify("team.updated", { teamId: team.id });
  }

  async endReviews(team: LiveTeam, retry?: ReadonlySet<string>) {
    const failed = new Set<string>();
    const errors: unknown[] = [];
    for (const row of this.repos.worktrees.reviews(team.id)) {
      if ((retry && !retry.has(row.review)) || this.currentReview(team, row.review, row.reviewer)) continue;
      try { await this.removeReview(team, row); }
      catch (err) {
        failed.add(row.review);
        if (!inUse(err)) errors.push(err);
      }
    }
    return { failed, errors };
  }
}

function mergeError(err: unknown): never {
  if (err instanceof MergeRefusal) throw new RpcError(ErrorCode.Conflict, err.message, { files: err.files });
  throw err;
}
