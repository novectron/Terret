import { removeProjectMemory } from "./project-memory.ts";
import { taskFolder } from "./session-membership.ts";
import { folderKey, insideFolder, normalizedFolder } from "@terret/platform";
import { sidebarFolders } from "./sidebar-folders.ts";
import type { Router } from "./router.ts";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve, win32 } from "node:path";
import { deleteRefs, listRefs, listWorktrees, repoLocation, worktreeBranches } from "@terret/git";
import { removeDocumentCopy } from "./document-copies.ts";
import { CHATS_PROJECT_ID, ErrorCode, RpcError, editDefaults, type DefaultsEdit, type Project, type ProjectGit } from "@terret/protocol";
import { checkpointFolder } from "./checkpoint-retention.ts";
import { storedLaunchSettings } from "./session-entry.ts";
import type { Entry, SessionCore } from "./session-core.ts";

export function reloadWorkingFolders(core: SessionCore): void {
  for (const row of core.repos.sessions.listSessions(true)) {
    const entry = core.entry(row.id);
    entry.summary = { ...entry.summary, cwd: row.cwd, worktree: row.worktree, sharedWorktree: row.sharedWorktree, settings: storedLaunchSettings(core.harnesses.get(row.harness), row.settings) };
    if (entry.view) entry.view = { ...entry.view, settings: entry.summary.settings };
  }
}

export function listProjects(core: SessionCore): Project[] {
  return core.repos.projects.listProjects(core.history.enabled).filter(p => p.id !== CHATS_PROJECT_ID && !core.removingProjects.has(p.id));
}

export function projectForSession(core: SessionCore, projectId: string, allowChats = false): Project {
  if (!allowChats && projectId === CHATS_PROJECT_ID) throw new RpcError(ErrorCode.InvalidParams, "Choose a project folder for this action");
  if (core.removingProjects.has(projectId)) throw new RpcError(ErrorCode.Conflict, "The project is being removed");
  const project = core.repos.projects.getProject(projectId);
  if (!project) throw new RpcError(ErrorCode.NotFound, "Unknown project");
  return project;
}

export function trustedProject(core: SessionCore, projectId: string) {
  const project = projectForSession(core, projectId);
  if (project.discovered || folderKey(realpathSync.native(project.path)) !== folderKey(project.path))
    throw new RpcError(ErrorCode.Conflict, "Trust and add this project folder first.");
  return project;
}

export function folderTrustCheck(core: SessionCore) {
  const added = core.repos.projects.listProjects().filter(project => project.id !== CHATS_PROJECT_ID && !project.discovered).map(project => project.path);
  let worktrees: Promise<string[]> | undefined;
  return async (path: string) => {
    let full = path;
    try { full = realpathSync.native(path); } catch { /* Missing folders can still have an added parent. */ }
    if (insideFolder(core.chatsDir, full) || added.some(root => insideFolder(root, full))) return false;
    worktrees ??= addedWorktrees(added);
    return !(await worktrees).some(root => insideFolder(root, full));
  };
}

export function folderNeedsTrust(core: SessionCore, path: string) {
  return folderTrustCheck(core)(path);
}

export async function requireAddedFolder(core: SessionCore, path: string) {
  if (await folderNeedsTrust(core, path)) throw new RpcError(ErrorCode.Conflict, "Use Trust and add for this folder first: " + path);
}

export async function draftFolder(core: SessionCore, path?: string) {
  return path && !await folderNeedsTrust(core, path) ? path : chatDirectory(core);
}

export function addProject(core: SessionCore, path: string, pin = true, notify = true): Project {
  let full = normalizedFolder(resolve(path));
  if (insideFolder(core.chatsDir, full)) throw new RpcError(ErrorCode.InvalidParams, "Open private chat folders from Chats");
  let isDir = false;
  try {
    isDir = statSync(full).isDirectory();
    if (isDir) full = normalizedFolder(realpathSync.native(full));
  } catch {
    isDir = false;
  }
  if (!isDir || insideFolder(core.chatsDir, full)) throw new RpcError(ErrorCode.InvalidParams, `Not a project folder: ${full}`);
  const { project, created } = ensureProject(core.repos, full, { pin });
  if (notify) projectsChanged(core, !created && !!core.history.enabled);
  return project;
}

export function ensureProject(repos: SessionCore["repos"], path: string, { pin = false, discovered = false }: { pin?: boolean; discovered?: boolean } = {}) {
  const existing = repos.projects.findProjectByPath(path);
  if (existing) {
    if (discovered) return { project: existing, created: false };
    repos.projects.keepProject(existing.id);
    return { project: repos.projects.setProjectVisibility(existing.id, pin || existing.pinned, false), created: false };
  }
  const project: Project = { id: randomUUID(), path, name: win32.basename(path) || basename(path) || path, createdAt: Date.now(), pinned: pin, hidden: false };
  repos.projects.insertProject(project, discovered);
  return { project, created: true };
}

export function projectsChanged(core: SessionCore, history = core.history.enabled) {
  core.notifyAll("project.updated", { projects: listProjects(core) });
  if (history) core.notifyAll("nativeSessions.changed", {});
}

export function showProject(core: SessionCore, id: string) {
  const project = projectForSession(core, id);
  setFolderVisibility(core, project, project.pinned, false);
}

export function setFolderVisibility(core: SessionCore, project: Project, pinned: boolean, hidden: boolean): Project {
  if (project.pinned === pinned && project.hidden === hidden) return project;
  const updated = core.repos.projects.setProjectVisibility(project.id, pinned, hidden);
  projectsChanged(core);
  return updated;
}

export function setProjectDefaults(core: SessionCore, projectId: string, edit: DefaultsEdit): Project {
  const project = projectForSession(core, projectId);
  const defaults = editDefaults(project.defaults, edit);
  core.repos.projects.setProjectDefaults(projectId, defaults);
  projectsChanged(core, false);
  return { ...project, defaults };
}

export async function pinProject(core: SessionCore, projectId: string, pinned: boolean): Promise<Project> {
  const project = projectForSession(core, projectId);
  if (pinned) await requireAddedFolder(core, project.path);
  if (pinned) core.repos.projects.keepProject(projectId);
  return setFolderVisibility(core, project, pinned, pinned ? false : project.hidden);
}

export function removeProject(core: SessionCore, projectId: string): void {
  const project = core.repos.projects.getProject(projectId);
  if (project && projectId !== CHATS_PROJECT_ID) setFolderVisibility(core, project, project.pinned, true);
}

type ProjectRemoval = { projectId: string; teams: string[]; checkpoints: [cwd: string, namespaces: string[]][] };

function projectRemovalFolder(core: SessionCore) {
  return join(dirname(core.chatsDir), "project-removals");
}

function projectRemovalFile(core: SessionCore, projectId: string) {
  return join(projectRemovalFolder(core), encodeURIComponent(projectId) + ".json");
}

export async function deleteProject(core: SessionCore, projectId: string, confirmedTeamIds: string[]): Promise<void> {
  const project = projectForSession(core, projectId);
  const teams = core.repos.teams.projectTeamIds(projectId);
  const confirmed = new Set(confirmedTeamIds);
  if (teams.length !== confirmed.size || teams.some(id => !confirmed.has(id))) {
    throw new RpcError(ErrorCode.Conflict, "The folder's teams changed. Review them before deleting.");
  }
  if (teams.some(id => /[\\/:*?"<>|]/.test(id))) throw new RpcError(ErrorCode.Conflict, "Invalid team database name");
  const entries = [...core.entries.values()].filter(e => e.summary.projectId === projectId);
  const namespaces = new Map<string, string[]>([[project.path, [...teams.map(id => `team/${id}`), ...entries.map(e => e.summary.id)]]]);
  for (const entry of entries) {
    const cwd = checkpointFolder(entry.summary, project.path);
    if (cwd !== project.path) namespaces.set(cwd, [...namespaces.get(cwd) ?? [], entry.summary.id]);
  }
  const receipt: ProjectRemoval = { projectId, teams, checkpoints: [...namespaces] };
  await core.lifecycle.whileGoingOffline(entries, async () => {
    const file = projectRemovalFile(core, projectId);
    mkdirSync(projectRemovalFolder(core), { recursive: true });
    writeFileSync(file + ".tmp", JSON.stringify(receipt), { flush: true });
    renameSync(file + ".tmp", file);
    core.removingProjects.add(projectId);
    projectsChanged(core);
    await finishProjectRemoval(core, receipt, entries);
    projectsChanged(core);
  }, "deleting");
}

async function finishProjectRemoval(core: SessionCore, receipt: ProjectRemoval, entries: Entry[]) {
  const { projectId, teams, checkpoints } = receipt;
  for (const entry of entries) await core.lifecycle.closeLive(entry);
  for (const [cwd, namespaces] of checkpoints) {
    if (!namespaces.length) continue;
    const names = new Set(namespaces);
    await core.checkpoints.maintenance(cwd, async () => {
      const refs = (await listRefs(cwd, "refs/terret/")).filter(ref => {
        const namespace = /^refs\/terret\/(team\/[^/]+|[^/]+)\//.exec(ref)?.[1];
        return namespace && names.has(namespace);
      });
      return deleteRefs(cwd, refs);
    });
  }
  await Promise.all(teams.map(id => core.fabric?.closeTeam(id)));
  for (const id of teams) {
    const file = join(core.teamsDir, `${id}.sqlite`);
    for (const suffix of ["", "-wal", "-shm"]) rmSync(file + suffix, { force: true });
  }
  for (const entry of entries) core.repos.sessions.releaseDocumentCopies(entry.summary.id, removeDocumentCopy);
  removeProjectMemory(dirname(core.chatsDir), projectId);
  core.repos.projects.deleteProject(projectId);
  for (const entry of entries) core.unregister(entry);
  rmSync(projectRemovalFile(core, projectId), { force: true });
  core.removingProjects.delete(projectId);
}

export async function recoverProjectRemovals(core: SessionCore) {
  const folder = projectRemovalFolder(core);
  if (!existsSync(folder)) return;
  for (const name of readdirSync(folder)) {
    if (!name.endsWith(".json")) continue;
    const receipt = JSON.parse(readFileSync(join(folder, name), "utf8")) as ProjectRemoval;
    core.removingProjects.add(receipt.projectId);
    const entries = [...core.entries.values()].filter(e => e.summary.projectId === receipt.projectId);
    try { await finishProjectRemoval(core, receipt, entries); }
    catch (error) { core.log.warn("project removal pending", { projectId: receipt.projectId, err: String(error) }); }
  }
}

export async function projectBranches(core: SessionCore, projectId: string) {
  const project = projectForSession(core, projectId);
  return (await worktreeBranches(project.path)).map(({ ref, current }) => ({ ref, current }));
}

export async function projectGit(core: SessionCore, projectId: string): Promise<ProjectGit> {
  if (projectId === CHATS_PROJECT_ID) return { isRepo: false, branch: null, hasCommits: false };
  const project = core.repos.projects.getProject(projectId);
  if (!project) throw new RpcError(ErrorCode.NotFound, "Unknown project");
  const info = await core.checkpoints.repo(project.path);
  return { isRepo: !!info, branch: info?.branch ?? null, hasCommits: !!info?.head };
}

export function chatDirectory(core: SessionCore): string {
  mkdirSync(core.chatsDir, { recursive: true });
  if (!core.repos.projects.getProject(CHATS_PROJECT_ID)) core.repos.projects.insertProject({
    id: CHATS_PROJECT_ID, name: "Chats", path: core.chatsDir, createdAt: Date.now(), pinned: false, hidden: false,
  });
  return core.chatsDir;
}

export function newChatFolder(core: SessionCore, sessionId: string): string {
  const path = join(chatDirectory(core), sessionId);
  mkdirSync(path);
  return path;
}

export function editorFolders(core: SessionCore) {
  // Include registered projects even when native history hides them from the sidebar.
  const roots = [core.worktreesDir, core.chatsDir, ...core.repos.projects.listProjects().map(project => project.path), ...core.repos.items.childFolders()];
  for (const entry of core.entries.values()) {
    roots.push(entry.summary.cwd, ...entry.summary.settings.extraRoots ?? []);
    const task = taskFolder(core, entry);
    if (task) roots.push(task);
    for (const child of entry.view?.children ?? []) if (child.cwd) roots.push(child.cwd);
  }
  return [...new Set(roots)];
}

/** A copied .git pointer can resolve to the same repository without being registered there. */
async function addedWorktrees(added: string[]) {
  const repositories = new Map<string, string[]>();
  const trusted = new Set<string>();
  for (const cwd of added) {
    const location = await repoLocation(cwd);
    if (!location || !insideFolder(location.root, cwd)) continue;
    const { commonDir, root } = location;
    const key = folderKey(commonDir);
    let worktrees = repositories.get(key);
    if (!worktrees) {
      // A prunable entry's folder is gone, so whatever now sits at that path is not this worktree.
      worktrees = (await listWorktrees(cwd)).filter(w => !w.bare && !w.prunable).map(w => resolve(w.path));
      repositories.set(key, worktrees);
    }
    if (worktrees.some(path => folderKey(path) === folderKey(root))) {
      for (const path of worktrees) trusted.add(path);
    }
  }
  return [...trusted];
}

export function registerProjectRoutes(router: Router, sm: SessionCore) {
  const ok = { ok: true as const };
  router
    .handle("project.list", () => listProjects(sm))
    .handle("project.sidebarFolders", () => sidebarFolders(listProjects(sm)))
    .handle("project.add", ({ path, pin }) => addProject(sm, path, pin))
    .handle("project.folderNeedsTrust", ({ path }) => folderNeedsTrust(sm, path))
    .handle("project.setDefaults", ({ projectId, edit }) => setProjectDefaults(sm, projectId, edit))
    .handle("project.pin", ({ projectId, pinned }) => pinProject(sm, projectId, pinned))
    .handle("project.hide", ({ projectId }) => (removeProject(sm, projectId), ok))
    .handle("project.delete", async ({ projectId, confirmedTeamIds }) => (await deleteProject(sm, projectId, confirmedTeamIds), ok))
    .handle("project.git", ({ projectId }) => projectGit(sm, projectId))
    .handle("project.branches", ({ projectId }) => projectBranches(sm, projectId));
}
