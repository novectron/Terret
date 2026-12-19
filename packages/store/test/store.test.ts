import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBackup, inspectDatabase, listBackups, mainFile, restoreBackup, restoreMarker } from "../src/backups.ts";
import { attachmentPath, attachmentViewerCache, importNativeAttachment, newAttachmentId, reclaimUnusedAttachments, Repos, Store, type HandoffRecord, type PendingNativeLocation } from "../src/index.ts";

const dirs: string[] = [];
const tempDb = () => {
  const dir = mkdtempSync(join(tmpdir(), "terret-store-"));
  dirs.push(dir);
  return join(dir, mainFile);
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const prereleaseMessage = "This data folder was created by a pre-release build; start with a new data folder";

describe("Store", () => {
  it("round-trips JSON values", () => {
    const store = Store.open(":memory:");
    expect(store.getJson("missing")).toBeUndefined();
    store.setJson("a", { x: 1 });
    store.setJson("a", { x: 2 });
    expect(store.getJson("a")).toEqual({ x: 2 });
    store.close();
  });

  it("persists across reopen and applies migrations once", () => {
    const file = tempDb();
    const first = Store.open(file);
    first.setJson("k", [1, 2, 3]);
    const projects = new Repos(first).projects;
    projects.insertProject({ id: "p", path: "C:/project", name: "Project", createdAt: 1 });
    expect(projects.scripts("p")).toEqual({});
    projects.setScripts("p", { build: "dotnet build" });
    first.close();
    const second = Store.open(file);
    try {
      expect(second.getJson("k")).toEqual([1, 2, 3]);
      expect(new Repos(second).projects.scripts("p")).toEqual({ build: "dotnet build" });
      expect(second.db.prepare("SELECT id, name FROM _migrations").all()).toEqual([{ id: 1, name: "release-baseline" }, { id: 2, name: "message-search" }, { id: 3, name: "project-scripts" }, { id: 4, name: "session-continuations" }, { id: 5, name: "session-reviews" }, { id: 6, name: "team-steer-target" }]);
    } finally { second.close(); }
  });

  it("syncs a file database at WAL checkpoints rather than on every commit", () => {
    const store = Store.open(tempDb());
    try {
      expect(store.db.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
      // 1 is NORMAL. The default, FULL, flushes each streamed item to disk before the next one is applied.
      expect(store.db.prepare("PRAGMA synchronous").get()).toEqual({ synchronous: 1 });
    } finally { store.close(); }
  });

  it.each([false, true])("refuses the pre-release schema (later migrations present: %s)", later => {
    const file = tempDb();
    const db = new DatabaseSync(file);
    try {
      db.exec(`CREATE TABLE _migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL) STRICT;
        INSERT INTO _migrations VALUES (1, 'schema', '');
        CREATE TABLE projects (id TEXT PRIMARY KEY, path TEXT NOT NULL UNIQUE) STRICT;`);
      if (later) db.exec("INSERT INTO _migrations VALUES (42, 'delegation-dispatch', '')");
    } finally { db.close(); }
    expect(() => inspectDatabase(file)).toThrow(prereleaseMessage);
    expect(() => Store.open(file)).toThrow(prereleaseMessage);
  });

  it("refuses to restore a pre-release backup before replacing the current store", async () => {
    const file = tempDb(), dir = dirname(file);
    const store = Store.open(file);
    try {
      store.db.exec("UPDATE _migrations SET name = 'schema' WHERE id = 1");
      const snapshot = await createBackup(dir);
      store.db.exec("UPDATE _migrations SET name = 'release-baseline' WHERE id = 1");
      store.setJson("k", "current");
      await expect(restoreBackup(dir, snapshot)).rejects.toThrow(prereleaseMessage);
      expect(store.getJson("k")).toBe("current");
    } finally { store.close(); }
  });

  it("rejects a captured team database with unknown migrations", async () => {
    const file = tempDb(), dir = dirname(file);
    Store.open(file).close();
    mkdirSync(join(dir, "teams"));
    const db = new DatabaseSync(join(dir, "teams", "future.sqlite"));
    try { db.exec("CREATE TABLE _migrations (id INTEGER); INSERT INTO _migrations VALUES (9999)"); }
    finally { db.close(); }
    await expect(restoreBackup(dir, await createBackup(dir))).rejects.toThrow(/future\.sqlite contains unknown migration 9999/);
    expect(existsSync(join(dir, restoreMarker))).toBe(false);
  });

  it.each([mainFile, "teams/one.sqlite", "attachments", "attachments/draft.txt", "inventory.json"])(
    "leaves the live folder alone if a backup loses %s", async missing => {
      const file = tempDb(), dir = dirname(file);
      Store.open(file).close();
      mkdirSync(join(dir, "teams"));
      const team = new DatabaseSync(join(dir, "teams", "one.sqlite"));
      try { team.exec("CREATE TABLE history (text TEXT)"); } finally { team.close(); }
      mkdirSync(join(dir, "attachments"));
      writeFileSync(join(dir, "attachments", "draft.txt"), "draft");
      const snapshot = await createBackup(dir);
      rmSync(join(dir, "backups", snapshot, missing), { recursive: true });
      await expect(restoreBackup(dir, snapshot)).rejects.toThrow(/inventory/);
      expect(existsSync(join(dir, restoreMarker))).toBe(false);
      expect(existsSync(file)).toBe(true);
      expect(existsSync(join(dir, "teams", "one.sqlite"))).toBe(true);
      expect(readFileSync(join(dir, "attachments", "draft.txt"), "utf8")).toBe("draft");
      expect(listBackups(dir)).toHaveLength(1);
    },
  );

  it("leaves the live folder alone if a backup attachment changes size", async () => {
    const dir = dirname(tempDb()), attachments = join(dir, "attachments");
    mkdirSync(attachments);
    writeFileSync(join(attachments, "draft.txt"), "original");
    const snapshot = await createBackup(dir);
    writeFileSync(join(dir, "backups", snapshot, "attachments", "draft.txt"), "cut");
    await expect(restoreBackup(dir, snapshot)).rejects.toThrow(/sizes.*inventory/);
    expect(readFileSync(join(attachments, "draft.txt"), "utf8")).toBe("original");
  });

  it("restores project memory with the database and clears it for older snapshots", async () => {
    const file = tempDb(), dir = dirname(file);
    Store.open(file).close();
    const older = await createBackup(dir);
    const notes = join(dir, "memory", "one");
    mkdirSync(notes, { recursive: true });
    const note = join(notes, "test.md");
    writeFileSync(note, "original");
    const saved = await createBackup(dir);
    writeFileSync(note, "later");
    await restoreBackup(dir, saved);
    expect(readFileSync(note, "utf8")).toBe("original");
    await restoreBackup(dir, older);
    expect(existsSync(note)).toBe(false);
  });

  it("restores a snapshot with no team databases and an empty attachment folder", async () => {
    const file = tempDb(), dir = dirname(file);
    Store.open(file).close();
    const attachments = join(dir, "attachments");
    mkdirSync(attachments);
    const snapshot = await createBackup(dir);
    writeFileSync(join(attachments, "later.txt"), "later");
    mkdirSync(join(dir, "teams"));
    const team = new DatabaseSync(join(dir, "teams", "later.sqlite"));
    try { team.exec("CREATE TABLE history (text TEXT)"); } finally { team.close(); }
    await restoreBackup(dir, snapshot);
    expect(existsSync(attachments)).toBe(true);
    expect(existsSync(join(attachments, "later.txt"))).toBe(false);
    expect(existsSync(join(dir, "teams", "later.sqlite"))).toBe(false);
  });

  it("rejects a backup whose name advertises a different schema", async () => {
    const file = tempDb(), dir = dirname(file);
    const store = Store.open(file);
    try { store.setJson("k", "before"); } finally { store.close(); }
    const snapshot = await createBackup(dir);
    const mislabeled = snapshot.replace(/-\d+-(?=\d{4}-)/, "-0-");
    renameSync(join(dir, "backups", snapshot), join(dir, "backups", mislabeled));
    await expect(restoreBackup(dir, mislabeled)).rejects.toThrow(/migrations do not match/);
    expect(existsSync(join(dir, restoreMarker))).toBe(false);
  });

  it("backs up attachment snapshots without copying regenerable viewer files", async () => {
    const dir = dirname(tempDb()), attachments = join(dir, "attachments");
    mkdirSync(attachments);
    const viewer = "open-" + "a".repeat(64) + ".txt";
    const cache = attachmentViewerCache(dir);
    mkdirSync(cache, { recursive: true });
    writeFileSync(join(cache, viewer), "viewer copy");
    writeFileSync(join(attachments, "draft.txt"), "draft");
    const snapshot = join(dir, "backups", await createBackup(dir));
    expect(existsSync(attachmentViewerCache(snapshot))).toBe(false);
    expect(existsSync(join(snapshot, "attachments", "draft.txt"))).toBe(true);
    expect(existsSync(join(cache, viewer))).toBe(true);
  });

  it("reclaims unreferenced managed attachment snapshots before backup while keeping referenced drafts, queues, goals and history", async () => {
    const dir = dirname(tempDb());
    const store = Store.open(join(dir, mainFile));
    const repos = new Repos(store);
    repos.projects.insertProject({ id: "p", name: "Proj", path: dir, createdAt: 1 });
    repos.sessions.insertSession({ id: "s", projectId: "p", harness: "claude", nativeId: null, coreTextSource: null, cwd: dir,
      title: "Chat", usage: null, archived: false, worktree: null, settings: { model: null, effort: null, mode: "ask", planMode: false }, createdAt: 1, updatedAt: 1 });

    const keepDraft = newAttachmentId(".txt");
    const keepQueue = newAttachmentId(".txt");
    const keepGoal = newAttachmentId(".png");
    const keepItem = newAttachmentId(".pdf");
    const keepChild = importNativeAttachment(dir, Buffer.from("child-bytes"), "png");
    const orphanUuid = newAttachmentId(".txt");
    const orphanNative = importNativeAttachment(dir, Buffer.from("orphan-native"), "txt");
    for (const id of [keepDraft, keepQueue, keepGoal, keepItem, orphanUuid]) {
      writeFileSync(attachmentPath(dir, id)!, "data");
    }

    repos.drafts.saveDraft({ id: "s", draft: { text: "", attachments: [{ id: "chip-d", part: { type: "document", path: keepDraft, name: "d.txt", mediaType: "text/plain" } }], mentions: {} }, fields: ["text", "attachments"],
      attachmentEdits: [{ id: "chip-d", value: { id: "chip-d", part: { type: "document", path: keepDraft, name: "d.txt", mediaType: "text/plain" } } }] });
    repos.queue.insertQueueItem({ id: "q1", sessionId: "s", clientMessageId: "q1", origin: "private", operation: "send", mode: "queue",
      input: [{ type: "document", path: keepQueue, name: "q.txt", mediaType: "text/plain" }], sender: null, state: "queued", turnId: null, createdAt: 1, updatedAt: 1 });
    repos.drafts.recordGoalSetup("g1", "s", "Obj", [{ type: "image", path: keepGoal }], { text: "", attachments: [{ id: "chip-g", part: { type: "image", path: keepGoal } }], mentions: {} }, []);
    repos.items.upsertItem("s", "i1", "t1", { kind: "user_message", id: "i1", turnId: "t1", status: "completed", startedAt: 1, completedAt: 1,
      input: [{ type: "document", path: keepItem, name: "i.pdf", mediaType: "application/pdf" }] });
    repos.items.saveChildHistory("s", { id: "c1", kind: "task", title: "Sub", parentId: "s", parentTurnId: "t1", rootTurnId: "t1", status: "completed",
      items: [{ kind: "user_message", id: "ci1", turnId: "ct1", status: "completed", startedAt: 1, completedAt: 1, input: [{ type: "image", path: keepChild }] }] });

    const removed = reclaimUnusedAttachments(dir, store.db);
    expect(removed.sort()).toEqual([orphanUuid.slice("terret-attachment:".length), orphanNative.slice("terret-attachment:".length)].sort());
    for (const kept of [keepDraft, keepQueue, keepGoal, keepItem, keepChild]) expect(existsSync(attachmentPath(dir, kept)!)).toBe(true);
    for (const gone of [orphanUuid, orphanNative]) expect(existsSync(attachmentPath(dir, gone)!)).toBe(false);

    const snapshot = join(dir, "backups", await createBackup(dir));
    for (const gone of [orphanUuid, orphanNative]) {
      expect(existsSync(join(snapshot, "attachments", gone.slice("terret-attachment:".length)))).toBe(false);
    }
    store.close();
  });

  it("rolls back the migration when the before-commit hook fails", () => {
    const file = tempDb();
    expect(() => Store.open(file, store => {
      store.setJson("k", "uncommitted");
      throw new Error("Interrupted startup");
    })).toThrow("Interrupted startup");
    expect(inspectDatabase(file).ids).toEqual([]);
    const reopened = Store.open(file);
    try { expect(reopened.getJson("k")).toBeUndefined(); } finally { reopened.close(); }
  });
});

describe("Repos", () => {
  it("acknowledges an absent draft when the session was deleted before saving", () => {
    const store = Store.open(":memory:");
    try {
      const { drafts } = new Repos(store);
      const draft = { text: "pending edit", attachments: [], mentions: {} };
      expect(drafts.saveDraft({ id: "deleted", draft, fields: ["text"] })).toEqual({ id: "deleted", draft: null });
      expect(drafts.getDraft("deleted")).toBeNull();
      expect(drafts.saveDraft({ id: "new", draft, fields: ["text"] })).toEqual({ id: "new", draft });
    } finally { store.close(); }
  });

  it("includes question-only conversations in native reconciliation", () => {
    const store = Store.open(":memory:");
    try {
      const { projects, sessions, items, native } = new Repos(store);
      projects.insertProject({ id: "p", path: "repo", name: "Project", createdAt: 1 });
      sessions.insertSession({ id: "s", projectId: "p", harness: "codex", nativeId: "native", cwd: "repo", title: "Chat",
        settings: { mode: "ask" }, usage: null, createdAt: 1, updatedAt: 1, archived: false, worktree: null });
      items.upsertItem("s", "placeholder", "turn", { kind: "assistant_message", text: "" });
      expect(items.hasAgentReply("s")).toBe(false);
      expect(native.unlistedSessions("codex")).toEqual([]);
      items.upsertItem("s", "question", "turn", { kind: "question" });
      expect(items.hasAgentReply("s")).toBe(true);
      expect(native.unlistedSessions("codex")).toEqual([{ nativeId: "native", cwd: "repo" }]);
      sessions.deleteSessions(["s"]);
      expect(store.db.prepare("SELECT can_probe FROM native_entries").get()).toEqual({ can_probe: 1 });
    } finally { store.close(); }
  });

  it("uses one identity for Windows path spellings on lookup, insert, and relocation", () => {
    const store = Store.open(":memory:");
    try {
      const { projects } = new Repos(store);
      const project = { id: "p", path: "C:/Work/App", name: "App", createdAt: 1 };
      const alias = String.raw`\\?\c:\WORK\temp\..\app` + "\\";
      projects.insertProject(project);
      expect(projects.findProjectByPath(alias)).toMatchObject(project);
      expect(() => projects.insertProject({ ...project, id: "other", path: alias })).toThrow(/UNIQUE/);
      projects.relocateProject("p", "D:/New/App");
      expect(projects.findProjectByPath(alias)).toBeUndefined();
      expect(projects.findProjectByPath("d:/new/app/")?.path).toBe("D:/New/App");
    } finally { store.close(); }
  });

  it("releases relocated document copies only after their last session owner is removed", () => {
    const store = Store.open(":memory:");
    try {
      const { projects, sessions, worktrees } = new Repos(store);
      projects.insertProject({ id: "p", path: "repo", name: "Project", createdAt: 1 });
      for (const id of ["parent", "child"]) {
        sessions.insertSession({ id, projectId: "p", harness: "codex", nativeId: null, cwd: "repo", title: "Chat",
          settings: {}, usage: null, createdAt: 1, updatedAt: 1, archived: false, worktree: null });
      }
      const moved = vi.fn(), old = "C:/portable/worktrees", current = "D:/portable/worktrees";
      const copy = "/session/.terret-attachments/note.txt";
      const external = "C:/external/.terret-attachments/note.txt";
      sessions.retainDocumentCopy("parent", old + copy, moved);
      sessions.retainDocumentCopy("parent", external, moved);
      sessions.inheritDocumentCopies("parent", "child");
      const releaseCurrent = sessions.retainDocumentCopy("child", current + copy, moved)!;
      store.transaction(() => worktrees.relocateRecordedPaths(old, current, path =>
        path.startsWith(old + "/") ? current + path.slice(old.length) : path));
      releaseCurrent();
      sessions.releaseDocumentCopies("parent", moved);
      expect(moved).not.toHaveBeenCalled();
      sessions.releaseDocumentCopies("child", moved);
      expect(moved.mock.calls.map(([path]) => path).sort()).toEqual([external, current + copy].sort());
    } finally { store.close(); }
  });

  it("persists a handoff's backup identity with its recovery record", () => {
    const file = tempDb();
    const record: HandoffRecord = { id: "handoff", sessionId: "s", source: "source", destination: "target",
      worktree: "tree", gitDir: "git", phase: "preparing", backup: { commonDir: "git", path: "backup", marker: "mark" } };
    const first = Store.open(file);
    try {
      const repos = new Repos(first);
      repos.handoffs.beginHandoff(record);
      repos.handoffs.setHandoffPhase(record.id, "cleaning");
    } finally { first.close(); }
    const reopened = Store.open(file);
    try {
      const repos = new Repos(reopened);
      expect(repos.handoffs.handoffs()).toEqual([{ ...record, phase: "cleaning" }]);
      repos.handoffs.endHandoff(record.id);
      expect(repos.handoffs.handoffs()).toEqual([]);
    } finally { reopened.close(); }
  });

  it("keeps native locations and interrupted moves before a catalog entry exists", () => {
    const file = tempDb();
    const move: PendingNativeLocation = { cwd: "target", committed: false, entry: {
      harness: "codex", nativeId: "thread", projectId: null, cwd: "source", title: "Conversation", customTitle: null,
      createdAt: 1, updatedAt: 2, archived: false, removedAt: null,
    } };
    const first = Store.open(file);
    try {
      const { native } = new Repos(first);
      native.setWorktreeLocation("codex", "thread", "source");
      native.prepareLocation(move);
      expect(native.get("codex", "thread")).toBeUndefined();
    } finally { first.close(); }
    const reopened = Store.open(file);
    try {
      const repos = new Repos(reopened);
      const { native } = repos;
      expect(native.location("codex", "thread")).toBe("source");
      expect(native.pendingLocations()).toEqual([move]);
      repos.projects.insertProject({ id: "p", path: "target", name: "Target", createdAt: 1 });
      repos.transaction(() => native.commitLocation(move, "p"));
      expect(native.pendingLocations()).toEqual([{ ...move, committed: true }]);
      native.finishLocation("codex", "thread");
      expect(native.pendingLocations()).toEqual([]);
      expect(native.get("codex", "thread")).toMatchObject({ cwd: "target", projectId: "p" });
      expect(native.location("codex", "thread")).toBe("target");
      expect(native.drop("codex", "thread")).toBe(true);
      expect(native.location("codex", "thread")).toBeUndefined();
    } finally { reopened.close(); }
  });

  it("merges usage-limit windows by observation time for each harness", () => {
    const store = Store.open(":memory:");
    try {
      const { usage } = new Repos(store);
      const quota = { label: "Quota", usedPercent: 5, resetsAt: null };
      const weekly = { ...quota, label: "Weekly", usedPercent: 10 };
      expect(usage.limits("codex")).toBeNull();
      usage.saveLimits("codex", { readAt: 20, status: "latest", windows: [quota] });
      usage.saveLimits("codex", { readAt: 10, windows: [{ ...quota, usedPercent: 1 }, weekly] });
      expect(usage.limits("codex")).toEqual({ readAt: 20, status: "latest",
        windows: [{ ...quota, reportedAt: 20 }, { ...weekly, reportedAt: 10 }] });
      expect(usage.limits("claude")).toBeNull();
    } finally { store.close(); }
  });

  it("retains team membership history and protects the baseline after a member leaves", () => {
    const store = Store.open(":memory:"), repos = new Repos(store);
    try {
      repos.projects.insertProject({ id: "p", path: "repo", name: "Project", createdAt: 1 });
      repos.sessions.insertSession({ id: "s", projectId: "p", harness: "codex", nativeId: null, cwd: "repo", title: "Chat",
        settings: { mode: "ask" }, usage: null, createdAt: 1, updatedAt: 1, archived: false, worktree: null });
      repos.checkpoints.setCheckpointBefore("s", "turn", "before", 1);
      repos.teams.insertTeam({ id: "team", projectId: "p", name: "Team", createdAt: 2 });
      repos.teams.insertTeamMember({ teamId: "team", sessionId: "s", displayName: "Mira", held: false, joinedAt: 2 });
      repos.teams.removeTeamMember("s");
      expect(repos.teams.hasTeamHistory("s")).toBe(true);
      expect(repos.checkpoints.getCheckpoint("s", "turn")?.teamId).toBe("team");
      expect(repos.checkpoints.checkpointTurns("s")).toEqual([{ turnId: "turn", protected: true }]);
    } finally { store.close(); }
  });

  it("keeps edits made before the first native id and gives a replacement id its own first push", () => {
    const store = Store.open(":memory:"), repos = new Repos(store);
    try {
      repos.projects.insertProject({ id: "p", path: "C:/Work", name: "Work", createdAt: 1 });
      repos.sessions.insertSession({ id: "s", projectId: "p", harness: "codex", nativeId: null, cwd: "C:/Work", title: "Chosen",
        titleChosen: true, settings: { mode: "ask" }, usage: null, createdAt: 1, updatedAt: 1, archived: false, worktree: null });
      repos.native.edited("s", "title");
      repos.sessions.updateSession("s", { nativeId: "first" });
      expect(repos.native.state("s").titlePending).toBe(true);
      repos.native.acknowledge("s", "title", true);
      repos.sessions.updateSession("s", { nativeId: "second" });
      expect(repos.native.state("s")).toMatchObject({ titlePending: true, titleSynced: false, archiveSynced: false });
    } finally { store.close(); }
  });

  it("stores projects, sessions and ordered items", () => {
    const store = Store.open(":memory:");
    const repos = new Repos(store);
    repos.projects.insertProject({ id: "p1", path: "C:/Work/App", name: "App", createdAt: 1 });
    expect(repos.projects.findProjectByPath("c:/work/app")?.id).toBe("p1");
    repos.sessions.insertSession({ id: "s1", projectId: "p1", harness: "codex", nativeId: null, cwd: "C:/Work/App", title: "New", settings: { mode: "ask" }, usage: null, createdAt: 1, updatedAt: 1, archived: false, worktree: null });
    repos.sessions.updateSession("s1", { nativeId: "thr", title: "Fix bug", updatedAt: 5 });
    expect(repos.sessions.getSession("s1")).toMatchObject({ nativeId: "thr", title: "Fix bug", updatedAt: 5, settings: { mode: "ask" } });

    repos.items.upsertItem("s1", "a", "t1", { id: "a", v: 1 });
    repos.items.upsertItem("s1", "b", "t2", { id: "b" });
    repos.items.upsertItem("s1", "a", "t1", { id: "a", v: 2 });
    const completed = { outcome: "completed", durationMs: 14 } as const;
    repos.items.saveTurnCompletion("s1", "t1", completed);
    repos.items.saveTurnCompletion("s1", "t2", { outcome: "interrupted", durationMs: 16 });
    expect(repos.items.listItems("s1")).toEqual([{ id: "a", v: 2 }, { id: "b" }]);
    repos.items.deleteTurns("s1", ["t2"]);
    expect(repos.items.listItems("s1")).toEqual([{ id: "a", v: 2 }]);
    expect(repos.items.listTurnCompletions("s1")).toEqual({ t1: completed });

    const secret = { id: "private", kind: "question", questions: [{ secret: true }], answers: { token: ["private-value"] } };
    repos.items.upsertItem("s1", secret.id, "t1", secret);
    expect(repos.items.listItems("s1").at(-1)).toEqual({ id: secret.id, kind: "question", questions: secret.questions });

    repos.projects.deleteProject("p1");
    expect(repos.sessions.listSessions(true)).toEqual([]);
    expect(repos.items.listTurnCompletions("s1")).toBeUndefined();
    store.close();
  });

  it("uses the checkpoint folder in planning turns and falls back to the session folder", () => {
    const store = Store.open(":memory:"), repos = new Repos(store);
    try {
      repos.projects.insertProject({ id: "p", path: "C:/Repo", name: "Repo", createdAt: 1 });
      repos.sessions.insertSession({ id: "s", projectId: "p", harness: "codex", nativeId: null, cwd: "C:/Repo/new-worktree",
        title: "Chat", settings: { mode: "ask" }, usage: null, createdAt: 1, updatedAt: 1, archived: false, worktree: null });
      repos.teams.insertTeam({ id: "team", projectId: "p", name: "Team", createdAt: 2 });
      repos.teams.insertTeamMember({ teamId: "team", sessionId: "s", displayName: "Mira", held: false, joinedAt: 2 });
      repos.planning.setPeriod("team", "period-1");
      repos.checkpoints.setCheckpointBefore("s", "t1", "b1", 10, false, "team", "C:/Repo/old-folder");
      repos.checkpoints.setCheckpointAfter("s", "t1", "a1", [], false, { periodId: "period-1", files: ["a.ts"], concurrent: false });
      repos.checkpoints.setCheckpointBefore("s", "t2", "b2", 20, false, "team", null);
      repos.checkpoints.setCheckpointAfter("s", "t2", "a2", [], false, { periodId: "period-1", files: ["b.ts"], concurrent: false });
      expect(repos.planning.listChangedTurns("team").map(row => ({ turnId: row.turnId, cwd: row.cwd }))).toEqual([
        { turnId: "t1", cwd: "C:/Repo/old-folder" },
        { turnId: "t2", cwd: "C:/Repo/new-worktree" },
      ]);
    } finally { store.close(); }
  });
});

it("refreshes search text only for changed messages and drops rewound matches", async () => {
  const store = Store.open(":memory:");
  try {
    const { projects, sessions, items } = new Repos(store);
    projects.insertProject({ id: "p", path: "repo", name: "Project", createdAt: 1 });
    sessions.insertSession({ id: "s", projectId: "p", harness: "codex", nativeId: "native", cwd: "repo", title: "Chat",
      settings: { mode: "ask" }, usage: null, createdAt: 1, updatedAt: 1, archived: false, worktree: null });
    const put = (id: string, text: string) => items.upsertItem("s", id, "turn", { kind: "assistant_message", text });
    for (let i = 0; i < 70; i++) put(String(i), "match");
    items.upsertItem("s", "tool", "turn", { kind: "tool", text: "hidden" });
    let reads = 0;
    const search = (q: string) => items.searchMessages(["s"], q, item => {
      reads++;
      return item.kind === "assistant_message" ? item.text : "";
    });
    expect(await search("match")).toEqual([{ sessionId: "s", itemId: "69", text: "match" }]);
    expect(reads).toBe(71);
    expect(await search("hidden")).toEqual([]);
    expect(reads).toBe(71);
    put("69", "changed");
    expect((await search("match"))[0]?.itemId).toBe("68");
    expect(reads).toBe(73);
    items.deleteTurns("s", ["turn"]);
    expect(await search("match")).toEqual([]);
  } finally { store.close(); }
});
