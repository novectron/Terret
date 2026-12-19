import { CHATS_PROJECT_ID, type Project, type ResultOf, type SessionSummary, type SyncedConversation, type TeamDetail } from "@terret/protocol";

export const RECENT_FOLDER_LIMIT = 5;
export type FolderFacts = ResultOf<"project.sidebarFolders">;
export type HistoryEntry = ({ session: SessionSummary; native?: SyncedConversation } |
  { session?: undefined; native: SyncedConversation }) & { updatedAt: number };
export type HistoryFolder = { project: Project; entries: HistoryEntry[]; teams: TeamDetail[]; activity: number; hasArchived: boolean };
export type FolderGroup = {
  path: string; root?: HistoryFolder; worktrees: HistoryFolder[]; pinned: boolean; activity: number;
};

export function groupSidebarHistory(projects: Project[], facts: FolderFacts, sessions: Record<string, SessionSummary>,
  synced: SyncedConversation[], teams: TeamDetail[], archivedTeams: string[] = []) {
  const folders = new Map<string, HistoryFolder>();
  const missing = new Set(facts.missing);
  const hidden = new Set(projects.filter(p => p.hidden).map(p => p.path));
  for (const project of projects) {
    if (project.hidden || missing.has(project.id) || hidden.has(facts.repositories[project.id] ?? "")) continue;
    folders.set(project.id, { project, entries: [], teams: [], activity: -Infinity, hasArchived: false });
  }
  const members = new Set<string>();
  for (const team of teams) {
    for (const m of team.members) members.add(m.sessionId);
    const folder = folders.get(team.projectId);
    if (!folder) continue;
    if (archivedTeams.includes(team.id)) { folder.hasArchived = true; continue; }
    folder.teams.push(team);
    folder.activity = Math.max(folder.activity, team.createdAt, ...team.members.map(m => sessions[m.sessionId]?.updatedAt ?? 0));
  }

  const chats: SessionSummary[] = [];
  const nativeKey = (harness: string, nativeId: string) => JSON.stringify([harness, nativeId]);
  const catalog = new Map(synced.map(n => [nativeKey(n.harness, n.nativeId), n]));
  for (const session of Object.values(sessions)) {
    const key = session.nativeId && nativeKey(session.harness, session.nativeId);
    const native = key ? catalog.get(key) : undefined;
    if (key) catalog.delete(key);
    if (members.has(session.id)) continue;
    // List a delegated chat under its parent unless the parent is archived.
    const parent = session.delegatedBy ? sessions[session.delegatedBy] : undefined;
    if (parent && !parent.archived) continue;
    if (session.projectId === CHATS_PROJECT_ID) {
      if (!session.archived) chats.push(session);
      continue;
    }
    const folder = folders.get(session.projectId);
    if (!folder) continue;
    if (session.archived) {
      if (!session.teamMember) folder.hasArchived = true;
      continue;
    }
    const source = native && !session.nativeGone && !native.hidden && native.removedAt === null ? native : undefined;
    const updatedAt = Math.max(session.updatedAt, source?.updatedAt ?? session.updatedAt);
    folder.entries.push({ session, native: source, updatedAt });
    folder.activity = Math.max(folder.activity, updatedAt);
  }
  for (const native of catalog.values()) {
    // An imported session already has one home, even while its deletion notification is settling.
    if (native.sessionId || !native.projectId || native.hidden || native.removedAt !== null) continue;
    const folder = folders.get(native.projectId);
    if (!folder) continue;
    if (native.archived) { folder.hasArchived = true; continue; }
    folder.entries.push({ native, updatedAt: native.updatedAt });
    folder.activity = Math.max(folder.activity, native.updatedAt);
  }
  chats.sort((a, b) => b.updatedAt - a.updatedAt);

  const groups = new Map<string, FolderGroup>();
  for (const folder of folders.values()) {
    const p = folder.project;
    const path = facts.repositories[p.id] ?? p.path;
    const group: FolderGroup = groups.get(path) ?? { path, worktrees: [], pinned: false, activity: -Infinity };
    if (path === p.path) group.root = folder;
    else group.worktrees.push(folder);
    group.pinned ||= p.pinned;
    group.activity = Math.max(group.activity, folder.activity);
    groups.set(path, group);
  }
  const all = [...groups.values()];
  for (const group of all) {
    if (group.activity === -Infinity) group.activity = Math.max(group.root?.project.createdAt ?? 0, ...group.worktrees.map(f => f.project.createdAt));
    group.worktrees.sort((a, b) => Number(b.project.pinned) - Number(a.project.pinned) || b.activity - a.activity || a.project.name.localeCompare(b.project.name));
  }
  const pinned = all.filter(g => g.pinned);
  const others = all.filter(g => !g.pinned).sort((a, b) => b.activity - a.activity || a.path.localeCompare(b.path));
  return { chats, pinned, recent: others.slice(0, RECENT_FOLDER_LIMIT), more: others.slice(RECENT_FOLDER_LIMIT) };
}
