import type { TerretClient } from "@terret/client-sdk";
import { defaultSettings, Project, SessionSummary, SyncedConversation, TeamDetail } from "@terret/protocol";
import { canArchiveTeam } from "../src/renderer/state/teams.ts";
import React, { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, onTestFinished, vi } from "vitest";
import { useConnection } from "../src/renderer/state/connection.ts";
import { useWorkspace } from "../src/renderer/state/workspace.ts";
import { Sidebar } from "../src/renderer/shell/Sidebar.tsx";
import { SidebarFolderGroup } from "../src/renderer/shell/SidebarFolder.tsx";
import { groupSidebarHistory, RECENT_FOLDER_LIMIT } from "../src/renderer/shell/sidebar-history.ts";

const project = (id: string, pinned = false) => Project.parse({ id, name: id, path: "C:/work/" + id, createdAt: 1000, pinned });
const native = (id: string, projectId: string, updatedAt: number, harness = "claude") => SyncedConversation.parse({
  nativeId: id, title: id, createdAt: 1, updatedAt, harness, projectId, cwd: "C:/work/" + projectId,
  archived: false, removedAt: null, hidden: false, sessionId: null, customTitle: null,
});
const session = (id: string, projectId: string, updatedAt: number) => SessionSummary.parse({
  id, projectId, harness: "claude", nativeId: id, title: id, createdAt: 1, updatedAt, cwd: "C:/work/" + projectId,
  status: "idle", pendingRequests: 0, archived: false, settings: { model: null, effort: null, mode: "ask", planMode: false },
});

it("hides New team in the sidebar when only Agent teams is off", () => {
  const workspace = useWorkspace.getState(), connection = useConnection.getState();
  const read = vi.spyOn(React, "useSyncExternalStore").mockImplementation((_subscribe, snapshot) => snapshot());
  onTestFinished(() => {
    read.mockRestore();
    useWorkspace.setState(workspace, true);
    useConnection.setState(connection, true);
  });
  useWorkspace.setState({ projects: [project("pinned", true)] });
  const settings = defaultSettings();
  const render = () => renderToStaticMarkup(createElement(Sidebar, { onNewSession: vi.fn() }));
  useConnection.setState({ settings });
  expect(render()).toContain("New team");
  useConnection.setState({ settings: { ...settings, integrations: { ...settings.integrations, agentTeams: false } } });
  expect(render()).not.toContain("New team");
});

it("puts pinned folders first and counts only overflow groups after ranking Terret and native activity", () => {
  const projects = Array.from({ length: RECENT_FOLDER_LIMIT + 2 }, (_, i) => project("folder" + i));
  const synced = projects.map((p, i) => native("entry" + i, p.id, i));
  for (let i = 0; i < 400; i++) synced.push(native("older" + i, "folder0", 0));
  const local = session("local", projects[0]!.id, 100);
  const groups = groupSidebarHistory([...projects, project("pin", true)], { missing: [], repositories: {} }, { local }, synced, []);
  expect(groups.pinned.map(g => g.root?.project.id)).toEqual(["pin"]);
  expect(groups.recent.map(g => g.root?.project.id)).toEqual(["folder0", "folder6", "folder5", "folder4", "folder3"]);
  expect(groups.more.map(g => g.root?.project.id)).toEqual(["folder2", "folder1"]);
  const renderEntry = vi.fn();
  const render = (group: typeof groups.recent[number]) => renderToStaticMarkup(createElement(SidebarFolderGroup, {
    group, renderEntry, teamsEnabled: false, onNew: vi.fn(), onImport: vi.fn(),
  }));
  expect(render(groups.recent[0]!)).toContain('aria-expanded="false"');
  expect(renderEntry).not.toHaveBeenCalled();
  expect(render(groups.pinned[0]!)).toContain('aria-expanded="true"');
});

it("opens the chosen CLI entry on demand and a slow earlier import cannot take back the selection", async () => {
  const workspace = useWorkspace.getState(), connection = useConnection.getState();
  onTestFinished(() => { useWorkspace.setState(workspace, true); useConnection.setState(connection, true); });
  const claude = session("claude-session", "repo", 1);
  const codex = { ...session("codex-session", "repo", 2), harness: "codex" };
  const pending = Promise.withResolvers<SessionSummary>();
  const request = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValueOnce(codex);
  useConnection.setState({ client: { request } as unknown as TerretClient });
  const first = workspace.openSynced({ harness: "claude", nativeId: "shared" });
  expect(useWorkspace.getState().selectedSessionId).toBeNull();
  await expect(workspace.openSynced({ harness: "codex", nativeId: "shared" })).resolves.toBe(codex.id);
  pending.resolve(claude);
  await expect(first).resolves.toBeUndefined();
  expect(request.mock.calls).toEqual([
    ["nativeSessions.open", { harness: "claude", nativeId: "shared" }],
    ["nativeSessions.open", { harness: "codex", nativeId: "shared" }],
  ]);
  expect(useWorkspace.getState().selectedSessionId).toBe(codex.id);
  expect(useWorkspace.getState().sessions[codex.id]).toEqual(codex);
});

it("groups worktrees under their repository and omits hidden and missing folders before counting", () => {
  const repo = project("repo"), tree = project("topic"), missing = project("gone", true);
  const hiddenTree = { ...project("other", true), hidden: true };
  const facts = { missing: [missing.id], repositories: { topic: repo.path, other: repo.path } };
  const entries = [native("thread", tree.id, 80), native("removed", tree.id, 90), native("archived", repo.id, 100)];
  entries[1]!.removedAt = 10;
  entries[2]!.archived = true;
  const build = (projects: Project[]) => groupSidebarHistory(projects, facts, {}, entries, []);
  const result = build([repo, tree, hiddenTree, missing]);
  expect(result.pinned).toEqual([]);
  expect(result.recent).toMatchObject([{ path: repo.path, activity: 80, worktrees: [
    { project: tree, entries: [{ native: entries[0] }] },
  ] }]);
  expect(build([{ ...repo, hidden: true }, tree]).recent).toEqual([]);
  expect(build([tree]).recent).toMatchObject([{ path: repo.path, worktrees: [{ project: tree }] }]);
});

it("keeps one row after import, including before the catalog refresh, and scopes native ids by CLI", () => {
  const p = project("repo");
  const saved = session("shared", p.id, 12);
  const same = native("shared", p.id, 20), codex = native("shared", p.id, 30, "codex");
  const build = () => groupSidebarHistory([p], { missing: [], repositories: {} }, { shared: saved }, [same, codex], []);
  expect(build().recent[0]?.root?.entries).toEqual([
    { session: saved, native: same, updatedAt: 20 }, { native: codex, updatedAt: 30 },
  ]);
  same.sessionId = saved.id;
  saved.archived = true;
  expect(build().recent[0]?.root?.entries).toEqual([{ native: codex, updatedAt: 30 }]);
});

it("keeps archived team members grouped and lets a stopped team return intact", () => {
  const p = project("repo", true);
  const member = session("member", p.id, 1);
  const team = TeamDetail.parse({ id: "team", projectId: p.id, name: "Review", createdAt: 1, state: "active",
    teamMode: "normal", defaultWorkspace: "shared", goal: { text: "Review", state: "active" }, threads: [],
    members: [{ sessionId: member.id, displayName: "Mira", harness: member.harness, presence: "idle", held: false }] });
  expect(canArchiveTeam(team)).toBe(false);
  team.members[0]!.held = true;
  expect(canArchiveTeam(team)).toBe(true);
  const folder = (ids: string[]) => groupSidebarHistory([p], { missing: [], repositories: {} },
    { [member.id]: member }, [], [team], ids).pinned[0]!.root;
  expect(folder([team.id])).toMatchObject({ hasArchived: true, entries: [], teams: [] });
  expect(folder([])).toMatchObject({ entries: [], teams: [team] });
  team.members[0]!.presence = "working";
  expect(canArchiveTeam(team)).toBe(false);
});

it("links folders with only synced archives to the archive", () => {
  const p = project("repo", true);
  const archived = { ...native("old", p.id, 20, "codex"), archived: true };
  const renderEntry = vi.fn();
  const render = (synced: SyncedConversation[]) => {
    const groups = groupSidebarHistory([p], { missing: [], repositories: {} }, {}, synced, []);
    return renderToStaticMarkup(createElement(SidebarFolderGroup, {
      group: groups.pinned[0]!, renderEntry, teamsEnabled: false, onNew: vi.fn(), onImport: vi.fn(),
    }));
  };
  const html = render([archived]);
  expect(html).toContain(">View archive</button>");
  expect(html).not.toContain("No chats");
  expect(renderEntry).not.toHaveBeenCalled();
  expect(render([{ ...archived, removedAt: 100 }])).toContain("No chats");
  expect(render([archived, native("active", p.id, 30)])).not.toContain("View archive");
});

it("lists a delegated chat under its parent and on its own once the parent is archived", () => {
  const repo = project("repo");
  const facts = { missing: [], repositories: {} };
  const parent = session("parent", repo.id, 10);
  const child = { ...session("child", repo.id, 20), delegatedBy: parent.id };
  const grandchild = { ...session("grandchild", repo.id, 30), delegatedBy: child.id };
  const listed = (sessions: SessionSummary[]) => groupSidebarHistory([repo], facts, Object.fromEntries(sessions.map(s => [s.id, s])), [], [])
    .recent[0]!.root!.entries.map(entry => entry.session?.id);
  expect(listed([parent, child, grandchild])).toEqual(["parent"]);
  expect(listed([{ ...parent, archived: true }, child, grandchild])).toEqual(["child"]);
});
