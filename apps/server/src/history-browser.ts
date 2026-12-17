import { folderKey, normalizedFolder } from "@terret/platform";

import type { Router } from "./router.ts";
import { nativeSessionPages } from "./native-session-pages.ts";
import { type Harness } from "@terret/harness-api";
import { CHATS_PROJECT_ID, ErrorCode, RpcError, type BrowserConversation, type NativeSessionRef } from "@terret/protocol";
import type { Repos } from "@terret/store";
import type { SessionCore } from "./session-core.ts";
import * as projectAccess from "./projects.ts";
import * as registry from "./harness-registry.ts";
import * as removal from "./session-removal.ts";
import { bounded, FOLDER_MS, HistoryPolicy, historyKey as key } from "./history-policy.ts";
import { sidebarFolders } from "./sidebar-folders.ts";

/** Browsing reads list metadata only. Creating a project or loading messages requires a user action. */
export class HistoryBrowser {
  private readonly sessions: SessionCore;
  private readonly repos: Repos;
  private readonly harnesses: Harness[];
  private readonly dataDir: string;
  private readonly chatsDir: string;
  constructor(sessions: SessionCore, repos: Repos, harnesses: Harness[], dataDir: string, chatsDir: string) {
    this.sessions = sessions;
    this.repos = repos;
    this.harnesses = harnesses;
    this.dataDir = dataDir;
    this.chatsDir = chatsDir;
  }

  private nativeOwnsArchive(harness: string) {
    return this.sessions.harnesses.get(harness)?.archiveOwner === "native";
  }

  async list(projectId?: string) {
    const project = projectId ? projectAccess.projectForSession(this.sessions, projectId, true) : undefined;
    const policy = new HistoryPolicy(this.dataDir, this.chatsDir);
    const listed = new Map<string, NativeSessionRef & { harness: string; cwd: string }>();
    const unavailable: string[] = [];
    await Promise.all(this.harnesses.map(async h => {
      try {
        await bounded(undefined, 15_000, async signal => {
          for await (const page of nativeSessionPages(h, { cwd: project?.path, archived: "all", signal }, this.sessions.log)) {
            signal.throwIfAborted();
            for (const ref of page) {
              const location = this.repos.native.location(h.id, ref.nativeId);
              if (location && project && folderKey(location) !== folderKey(project.path) &&
                this.repos.native.get(h.id, ref.nativeId)?.projectId !== project.id) continue;
              const cwd = location ?? ref.cwd ?? project?.path;
              if (cwd && policy.nativeFolder(cwd)) {
                listed.set(key(h.id, ref.nativeId), { ...ref, harness: h.id, cwd });
              }
            }
          }
        });
      } catch (err) {
        this.sessions.log.warn("could not list native conversations", { harness: h.id, err: String(err) });
        unavailable.push(h.displayName);
      }
    }));

    const saved = new Map(this.sessions.listSessions(true).filter(s => s.nativeId).map(s => [key(s.harness, s.nativeId!), s]));
    const removing = new Set([...this.sessions.entries.values()].flatMap(({ summary }) =>
      summary.nativeId && this.sessions.removingProjects.has(summary.projectId) ? [key(summary.harness, summary.nativeId)] : []));
    const rows = new Map<string, BrowserConversation>();
    const groups = new Map<string, string>();
    const folders = new Map(this.repos.projects.listProjects().map(p => [folderKey(p.path), p.path]));
    const folder = (cwd: string) => {
      const id = folderKey(cwd);
      if (!folders.has(id)) folders.set(id, normalizedFolder(cwd));
      return folders.get(id)!;
    };
    const firstPrompt = (id?: string | null) => id ? this.repos.native.firstInput(id)
      ?.flatMap(part => part.type === "text" ? [part.text] : []).join(" ") ?? null : null;
    for (const [id, ref] of listed) {
      const session = saved.get(id);
      if (removing.has(id)) continue;
      if ((ref.createdByTerret && !session) || session?.teamMember) continue;
      if (project && session && session.projectId !== projectId) continue;
      if (session) groups.set(id, session.projectId);
      rows.set(id, { harness: ref.harness, nativeId: ref.nativeId, cwd: folder(session?.cwd ?? ref.cwd), title: session?.title ?? ref.title,
        updatedAt: ref.updatedAt, branch: ref.branch, firstPrompt: ref.firstPrompt ?? firstPrompt(session?.id),
        archived: this.nativeOwnsArchive(ref.harness) ? ref.archived : session?.archived ?? ref.archived,
        action: session ? "Open" : "Import" });
    }
    for (const n of this.repos.native.list(undefined, true)) {
      if (n.projectId && this.sessions.removingProjects.has(n.projectId)) continue;
      const id = key(n.harness, n.nativeId), ref = listed.get(id);
      if (project && !ref && n.projectId !== project.id && folderKey(n.cwd) !== folderKey(project.path)) continue;
      if (n.removedAt === null && !n.sessionId && !this.sessions.history.enabled &&
        !this.repos.native.location(n.harness, n.nativeId)) continue;
      if (n.projectId) groups.set(id, n.projectId);
      rows.set(id, { harness: n.harness, nativeId: n.nativeId, cwd: folder(saved.get(id)?.cwd ?? n.cwd), title: n.title,
        firstPrompt: ref?.firstPrompt ?? firstPrompt(n.sessionId),
        updatedAt: n.updatedAt, branch: ref?.branch ?? null,
        archived: this.nativeOwnsArchive(n.harness)
          ? ref?.archived ?? n.archived : n.archived,
        action: n.removedAt !== null ? "Bring back" : "Open" });
    }
    for (const [id, session] of saved) {
      if (session.teamMember || session.nativeGone || rows.has(id) || (projectId && session.projectId !== projectId)) continue;
      groups.set(id, session.projectId);
      rows.set(id, { harness: session.harness, nativeId: session.nativeId!, cwd: folder(session.cwd),
        title: session.title, firstPrompt: firstPrompt(session.id), branch: null, updatedAt: session.updatedAt, archived: session.archived, action: "Open" });
    }
    const projects = this.repos.projects.listProjects().filter(p => p.id !== CHATS_PROJECT_ID);
    const byPath = new Map(projects.map(p => [folderKey(p.path), p]));
    const unregistered = new Map<string, (typeof projects)[number]>();
    for (const [id, row] of rows) {
      const path = folderKey(row.cwd);
      if (!groups.has(id) && !byPath.has(path) && !unregistered.has(path) && !policy.privateChat(row.cwd)) {
        unregistered.set(path, { id: "browser:" + path, path: row.cwd, name: row.cwd, createdAt: 0, pinned: false, hidden: false });
      }
    }
    const facts = projects.some(p => p.hidden) ? await sidebarFolders([...projects, ...unregistered.values()], true)
      : { missing: [], repositories: {} };
    const needsTrust = projectAccess.folderTrustCheck(this.sessions);
    const visible = await Promise.all([...rows].map(async ([id, row]) => {
      const projectId = groups.get(id);
      const path = folderKey(row.cwd);
      const project = (projectId && this.repos.projects.getProject(projectId)) || byPath.get(path);
      if (policy.privateChat(row.cwd, projectId) || (saved.get(id)?.nativeGone && row.action === "Open")) return;
      const candidate = project ?? unregistered.get(path);
      const hiddenRoot = candidate && HistoryPolicy.hiddenRoot(candidate, byPath, facts);
      const { display } = await policy.evaluate({ ...row, projectId, removed: row.action === "Bring back",
        known: row.action !== "Import" }, undefined, { project, hiddenRoot });
      const { otherReason, folderMissing } = display;
      const canLocate = (otherReason === "missingFolder" || folderMissing) &&
        this.harnesses.some(h => h.id === row.harness && h.nativeLocation?.locate);
      return { ...row, otherReason, folderMissing, canLocate: canLocate || undefined,
        needsTrust: ((!row.archived && !saved.has(id)) || row.action === "Bring back") && await needsTrust(row.cwd) || undefined,
        projectToRevealId: otherReason === "hiddenFolder" ? display.hiddenProjects[0]?.id : undefined };
    }));
    return { rows: visible.filter(r => r !== undefined), unavailable };
  }

  async find(query: string, archived: boolean) {
    const matches = await Promise.all(this.harnesses.map(async h => {
      if (!h.history?.search) return;
      const ids = await bounded(undefined, FOLDER_MS, () => h.history!.search!(query, archived ? "only" : false)).catch(err => {
        this.sessions.log.warn("could not search native conversations", { harness: h.id, err: String(err) });
        return null;
      });
      return ids && { harness: h.id, ids };
    }));
    return matches.filter(m => !!m);
  }

  async supportsPrLookup() {
    const results = await Promise.all(this.harnesses.map(h => h.supportsPrLookup?.()));
    return results.some(Boolean);
  }

  async byPr(projectId: string | undefined, pr: string) {
    const { rows } = await this.list(projectId);
    const url = (value: string) => {
      const parsed = URL.parse(value);
      return parsed && (parsed.origin + parsed.pathname).replace(/\/$/, "").toLowerCase();
    };
    const isNumber = /^\d+$/.test(pr);
    const requested = isNumber ? pr : url(pr);
    if (!requested) return { matches: [], unreadable: 0 };
    let unreadable = 0;
    const matches = await Promise.all(this.harnesses.map(async adapter => {
      if (!adapter.linkedPr || !await adapter.supportsPrLookup?.()) return;
      const ids: string[] = [];
      const candidates = rows.filter(row => row.harness === adapter.id);
      const transcriptFolders = new Map(this.sessions.listSessions(true)
        .filter(s => s.harness === adapter.id && s.nativeId && s.settings.transcriptCwd)
        .map(s => [s.nativeId!, s.settings.transcriptCwd!]));
      let remaining = candidates.length;
      await bounded(new AbortController().signal, 30_000, async signal => {
        // Bound open transcripts while scanning a large history.
        const scan = async () => {
          for (let row = candidates.pop(); row; row = candidates.pop()) {
            signal.throwIfAborted();
            try {
              const link = await adapter.linkedPr!(transcriptFolders.get(row.nativeId) ?? row.cwd, row.nativeId, signal);
              if (signal.aborted) return;
              remaining--;
              if (link && (isNumber ? String(link.number) : url(link.url)) === requested) ids.push(row.nativeId);
            } catch { /* Unreadable transcripts count as unsearched. */ }
          }
        };
        await Promise.all(Array.from({ length: Math.min(4, candidates.length) }, scan));
      }).catch(err => this.sessions.log.warn("could not finish the native pull request scan", { harness: adapter.id, err: String(err) }));
      unreadable += remaining;
      return { harness: adapter.id, ids };
    }));
    return { matches: matches.filter(m => !!m), unreadable };
  }

  async preview(harness: string, nativeId: string, cwd: string) {
    const adapter = registry.harness(this.sessions, harness);
    const saved = this.sessions.sessionForNative(harness, nativeId);
    const entry = this.repos.native.get(harness, nativeId);
    cwd = saved?.cwd ?? entry?.cwd ?? cwd;
    if (saved?.teamMember || new HistoryPolicy(this.dataDir, this.chatsDir).privateChat(cwd, saved?.projectId ?? entry?.projectId))
      throw new RpcError(ErrorCode.Conflict, "This conversation cannot be previewed here");
    if (!adapter.history?.read) throw new RpcError(ErrorCode.Conflict, "This CLI cannot preview conversations");
    return adapter.history?.read({ nativeId, cwd: saved?.settings.transcriptCwd ?? cwd });
  }

  async open(harness: string, nativeId: string, cwd: string) {
    const entry = this.repos.native.get(harness, nativeId);
    if (entry?.removedAt != null) throw new RpcError(ErrorCode.Conflict, "Bring this conversation back before opening it");
    const existing = this.sessions.sessionForNative(harness, nativeId);
    cwd = existing?.cwd ?? entry?.cwd ?? cwd;
    if (existing) {
      if (existing.teamMember) throw new RpcError(ErrorCode.Conflict, "Open this conversation from its team");
      return existing;
    }
    if (this.sessions.history.enabled && entry?.projectId) return this.sessions.nativeHistory.openSynced(harness, nativeId, true, entry);
    await projectAccess.requireAddedFolder(this.sessions, cwd);
    const project = this.repos.projects.findProjectByPath(normalizedFolder(cwd)) ?? projectAccess.addProject(this.sessions, cwd, false);
    return this.sessions.nativeHistory.importNative(project.id, harness, nativeId, { cwd, catalog: entry });
  }

  async bringBack(harness: string, nativeId: string) {
    const entry = this.repos.native.get(harness, nativeId);
    if (!entry) throw new RpcError(ErrorCode.NotFound, "This conversation is no longer on the removed list");
    if (entry.removedAt === null) return;
    const policy = new HistoryPolicy(this.dataDir, this.chatsDir);
    if (policy.privateChat(entry.cwd, entry.projectId)) {
      throw new RpcError(ErrorCode.NotFound, "This conversation is no longer on the removed list");
    }
    if (!await policy.readable(entry.cwd)) {
      throw new RpcError(ErrorCode.Conflict, "Locate the conversation's folder before bringing it back");
    }
    await projectAccess.requireAddedFolder(this.sessions, entry.cwd);
    // Folder deletion leaves the native identity and cwd, but clears the foreign key.
    const projectId = entry.projectId ?? projectAccess.addProject(this.sessions, entry.cwd, false, false).id;
    await this.sessions.nativeHistory.importNative(projectId, harness, nativeId, { cwd: entry.cwd, catalog: entry });
  }

  async reveal(projectId: string) {
    const projects = this.repos.projects.listProjects().filter(p => p.id !== CHATS_PROJECT_ID);
    const byPath = new Map(projects.map(p => [folderKey(p.path), p]));
    const project = this.repos.projects.getProject(projectId);
    if (!project) throw new RpcError(ErrorCode.NotFound, "This folder is no longer saved");
    const facts = await sidebarFolders(projects, true);
    const root = HistoryPolicy.hiddenRoot(project, byPath, facts);
    if (root?.hidden) projectAccess.showProject(this.sessions, root.id);
    if (project.hidden) projectAccess.showProject(this.sessions, project.id);
  }

  async unarchive(harness: string, nativeId: string, cwd: string) {
    const row = this.repos.native.get(harness, nativeId);
    const id = this.repos.native.sessionId(harness, nativeId);
    const saved = id ? this.repos.sessions.getSession(id) : undefined;
    cwd = saved?.cwd ?? row?.cwd ?? cwd;
    if ((id && this.repos.teams.getTeamMember(id)) || row?.removedAt != null ||
      new HistoryPolicy(this.dataDir, this.chatsDir).privateChat(cwd, saved?.projectId ?? row?.projectId)) {
      throw new RpcError(ErrorCode.Conflict, "This conversation cannot be unarchived here");
    }
    const adapter = registry.harness(this.sessions, harness);
    // A native archive can include threads without an assistant reply.
    if (id && (adapter.archiveOwner !== "native" || this.repos.items.hasAgentReply(id))) return removal.archive(this.sessions, id, false);
    if (!adapter.history?.archive) throw new RpcError(ErrorCode.Conflict, "This CLI cannot unarchive conversations");
    await adapter.history?.archive({ harness: adapter.id, nativeId, cwd }, false);
    const current = this.repos.native.get(harness, nativeId);
    if (current) this.repos.native.save({ ...current, archived: false });
    if (id) await removal.archive(this.sessions, id, false);
  }
}

export function registerHistoryRoutes(router: Router, sm: SessionCore) {
  const ok = { ok: true as const };
  router
    .handle("nativeSessions.prLookup", () => sm.browser.supportsPrLookup())
    .handle("nativeSessions.byPr", ({ projectId, pr }) => sm.browser.byPr(projectId, pr))
    .handle("nativeSessions.browse", ({ projectId }) => sm.browser.list(projectId))
    .handle("nativeSessions.preview", ({ harness, nativeId, cwd }) => sm.browser.preview(harness, nativeId, cwd))
    .handle("nativeSessions.find", ({ query, archived }) => sm.browser.find(query, archived))
    .handle("nativeSessions.locate", async ({ harness, nativeId, cwd, previousCwd }) => {
      await sm.locations.locate(harness, nativeId, previousCwd, cwd);
      return ok;
    })
    .handle("nativeSessions.reveal", async ({ projectId }) => (await sm.browser.reveal(projectId), ok))
    .handle("nativeSessions.unarchive", async ({ harness, nativeId, cwd }) => {
      await sm.browser.unarchive(harness, nativeId, cwd);
      sm.notifyAll("nativeSessions.changed", {});
      return ok;
    })
    .handle("nativeSessions.bringBack", async ({ harness, nativeId }) => {
      await sm.browser.bringBack(harness, nativeId);
      return ok;
    })
    .handle("nativeSessions.sync", () => { void sm.history.run(); return ok; })
    .handle("nativeSessions.syncStatus", () => ({ unavailable: sm.history.unavailable }))
    .handle("nativeSessions.synced", () => sm.nativeHistory.syncedConversations())
    .handle("nativeSessions.open", ({ harness, nativeId, cwd }) =>
      cwd ? sm.browser.open(harness, nativeId, cwd) : sm.nativeHistory.openSynced(harness, nativeId));
}
