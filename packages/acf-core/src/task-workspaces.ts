import { type Store, addNotice } from "./store.ts";
import { refuse, query, type Operation } from "./types.ts";
import { invalid, missing, nonempty, prerequisitesPassed, stringList, taskById, type Task, acceptedRevision, workspaceOf, defaultWorkspace, workspaceRoot, type Workspace } from "./work-records.ts";

export type WorkspaceRequest = {
  task: string; workspace: Workspace; expectedPaths: string[];
  prerequisites: { id: string; title: string; revision: string }[];
};

export function workspaceRequest(store: Store, root: Task): WorkspaceRequest {
  const prerequisites = new Map<string, { id: string; title: string; revision: string }>();
  const deps = store.db.prepare("SELECT t.* FROM tasks t JOIN task_dependencies d ON d.prerequisite = t.id WHERE d.task = ? ORDER BY d.rowid").all(root.id) as Task[];
  for (const dep of deps) {
    const family = workspaceRoot(store, dep);
    const revision = acceptedRevision(family);
    if (revision && family.started_workspace === "worktree" && family.merged_revision !== revision) {
      prerequisites.set(family.id, { id: family.id, title: family.title, revision });
    }
  }
  return { task: root.id, workspace: workspaceOf(store, root), expectedPaths: stringList(root.expected_paths), prerequisites: [...prerequisites.values()] };
}
export function unmergedTasks(store: Store) {
  return store.db.prepare(`SELECT id, title, accepted_revision AS revision FROM tasks
    WHERE parent IS NULL AND state = 'complete' AND started_workspace = 'worktree'
    AND accepted_revision IS NOT NULL AND merged_revision IS NOT accepted_revision ORDER BY rowid`).all() as
    { id: string; title: string; revision: string }[];
}

export const workspaceOps: Record<string, Operation> = {
  "host.acceptedWorkTask": query((store, actor, { revision }) => actor.kind === "host" && nonempty(revision)
    ? { ok: true, value: store.db.prepare("SELECT task FROM accepted_work WHERE revision = ?").get(revision)?.task as string ?? null }
    : invalid("Supply an accepted revision.")),
  "host.workspaceReady"(store, actor, { id, agent }) {
    if (actor.kind !== "host" || !nonempty(agent) || !nonempty(id)) return invalid("Supply the waiting task and member.");
    const task = taskById(store, id);
    if (task?.state === "open" && store.db.prepare("SELECT 1 FROM participants WHERE id = ? AND NOT removed").get(agent)) {
      addNotice(store, agent, "task.available", `The prerequisites for ${task.title} are merged. Claim task ${id} to start work.`, null, null, id);
    }
    return { ok: true, value: id };
  },
  "work.workspaceDefault": query(store => ({ ok: true, value: defaultWorkspace(store) })),
  "work.setWorkspace"(store, actor, { id, workspace }) {
    if (actor.kind !== "user" || (workspace !== "shared" && workspace !== "worktree" && workspace !== null)) return invalid("Choose a task workspace.");
    if (id === undefined && workspace !== null) store.db.prepare("UPDATE team_identity SET default_workspace = ?").run(workspace);
    else {
      const task = nonempty(id) && taskById(store, id);
      if (!task) return missing("task");
      if (task.parent || task.started_workspace || task.state !== "open") return refuse("workspace_in_use", "Choose the folder before work on the parent task starts.");
      store.db.prepare("UPDATE tasks SET workspace_override = ? WHERE id = ?").run(workspace, task.id);
    }
    store.changed = true;
    return { ok: true, value: workspace };
  },
  "host.workspaceRequest": query((store, actor, { id }) => {
    const task = nonempty(id) && taskById(store, id);
    return actor.kind === "host" && task ? { ok: true, value: workspaceRequest(store, workspaceRoot(store, task)) } : missing("task");
  }),
  "host.workspaceWait": query((store, actor, { id }) => {
    const task = nonempty(id) && taskById(store, id);
    if (actor.kind !== "host" || !task) return missing("task");
    const eligible = task.state === "open" && prerequisitesPassed(store, task.id);
    return { ok: true, value: eligible ? workspaceRequest(store, workspaceRoot(store, task)) : null };
  }),
  "host.workingTask": query((store, actor, { agent }) => {
    if (actor.kind !== "host" || !nonempty(agent)) return invalid("Supply a member.");
    const t = store.db.prepare(`SELECT t.* FROM task_implementors i JOIN tasks t ON t.id = i.task
      WHERE i.agent = ? AND i.active ORDER BY i.claimed_at DESC LIMIT 1`).get(agent) as Task | undefined;
    return { ok: true, value: t ? workspaceRoot(store, t).id : null };
  }),
  "host.revisionMerged"(store, actor, { id, revision }) {
    const t = nonempty(id) && taskById(store, id);
    if (actor.kind !== "host" || !t || t.started_workspace !== "worktree" || !nonempty(revision) || acceptedRevision(t) !== revision) {
      return refuse("stale_revision", "Refresh the accepted revision before merging.");
    }
    store.db.prepare("UPDATE tasks SET merged_revision = ? WHERE id = ?").run(revision, id);
    store.changed = true;
    return { ok: true, value: revision };
  },
};
