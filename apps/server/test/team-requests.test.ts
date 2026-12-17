import * as sessionOpsTranscript from "../src/session-transcript.ts";
import { mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { ErrorCode, PendingRequest } from "@terret/protocol";
import { describe, expect, it, vi } from "vitest";
import { teamRequest } from "../src/fabric/team-request.ts";

const choices = [{ id: "allow", label: "Allow once" }, { id: "deny", label: "Deny" }];
import { folder } from "./fabric-fixture.ts";
import { fixture, mira, theo } from "./team-host-fixture.ts";

describe("team member approvals", () => {
  it("uses safe Action center labels and shows tool details directly in chat", async () => {
    const f = await fixture();
    const team = await f.create([mira]), sessionId = team.members[0]!.sessionId;
    f.server.teams.advance(2000);
    await vi.waitFor(() => expect(f.sdk.last()?.inputs).toHaveLength(1));
    const { canUseTool, onElicitation } = f.sdk.last().options;
    const abort = new AbortController();
    const opts = (id: string) => ({ toolUseID: id, requestId: id, signal: abort.signal });
    await f.client.request("session.subscribe", { sessionId });
    const opened = vi.fn();
    const unsubscribe = f.client.on("session.event", ({ event }) => {
      if (event.type === "request.opened" && event.request.id === "tool") opened(event.request);
    });
    const command = Array(7).fill("echo hello").join("\r\n") + " && echo last";
    void canUseTool!("Bash", { command }, { ...opts("bash"), defaultToNo: true });
    const input = { query: "private@example.test", files: [{ path: join(f.dataDir, "outside") }] };
    const tool = canUseTool!("Lookup", input, { ...opts("tool"), title: "Find a match" });
    void canUseTool!("AskUserQuestion", { questions: [{ question: "Which file?", header: "File", options: [] }] }, opts("question"));
    void canUseTool!("ExitPlanMode", { plan: "Private plan text" }, opts("plan"));
    void onElicitation!({ serverName: "example", message: "Choose an account", requestedSchema: { type: "object" } }, opts("elicit"));

    await vi.waitFor(() => expect(sessionOpsTranscript.subscribe(f.server.sessions, "test", sessionId).view.requests).toHaveLength(5));
    const [member] = (await f.client.request("team.get", { teamId: team.id })).members;
    const flags = { defaultToNo: false, outsideFolders: false };
    // Inline answers need both allow and deny; forms and plans never offer them.
    expect(member!.requests.map(r => r.kind && "allowDeny" in r && r.allowDeny)).toEqual([true, true, false, false, false]);
    expect(member!.requests).toMatchObject([
      { ...flags, kind: "command", id: "bash", title: "Run a command", command, defaultToNo: true },
      { ...flags, kind: "tool", id: "tool", title: "Use a tool", name: "Lookup", outsideFolders: true,
        hasDetails: true },
      { ...flags, kind: "question", id: "question", title: "Answer a question" },
      { ...flags, kind: "plan_approval", id: "plan", title: "Approve a plan" },
      { ...flags, kind: "mcp_elicitation", id: "elicit", title: "Review an MCP request" },
    ]);
    const snapshot = await f.client.request("session.subscribe", { sessionId });
    await vi.waitFor(() => expect(opened).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      name: "Lookup", title: "Find a match", input,
    })));
    unsubscribe();
    expect(JSON.stringify(member)).not.toContain("private@example.test");
    expect(snapshot.view.requests).toContainEqual(expect.objectContaining({ id: "tool", input }));
    await f.client.request("session.respond", { sessionId, requestId: "tool", response: { kind: "decision", decision: "allow" } });
    expect(await tool).toMatchObject({ behavior: "allow", updatedInput: input });
    abort.abort();
    await expect(f.client.request("session.respond", { sessionId, requestId: "bash", response: { kind: "decision", decision: "deny" } }))
      .rejects.toMatchObject({ code: ErrorCode.RequestNotPending });
  });

  it("maps Codex change kinds and both move paths, carries human-command defaults and declines without interrupting", async () => {
    const f = await fixture();
    const team = await f.create([theo]), sessionId = team.members[0]!.sessionId;
    f.server.teams.advance(2000);
    await vi.waitFor(() => expect(f.rpc.calls("turn/start")).toHaveLength(1));
    const task = join(f.dataDir, "task");
    mkdirSync(task);
    vi.spyOn(f.server.teams, "activeFolder").mockReturnValue(task);
    const native = { threadId: "thr_1", turnId: "codex-1", itemId: "patch" };
    const moved = join(task, "renamed.ts");
    f.rpc.notify("item/started", { ...native, item: { id: native.itemId, type: "fileChange", status: "inProgress", changes: [
      { path: "added.ts", kind: { type: "add" }, diff: "+private code" },
      { path: "old.ts", kind: { type: "delete" }, diff: "-old code" },
      { path: "edit.ts", kind: { type: "update", move_path: null }, diff: "+edit" },
      { path: "move.ts", kind: { type: "update", move_path: moved }, diff: "" },
    ] } });
    const approval = f.rpc.request("item/fileChange/requestApproval", native);
    void f.rpc.request("item/commandExecution/requestApproval", { ...native, itemId: "cmd", kind: "humanCommand", command: "git status", cwd: task });
    void f.rpc.request("item/permissions/requestApproval", { ...native, itemId: "perms", permissions: { fileSystem: { write: [f.dataDir] } } });
    await vi.waitFor(() => expect(sessionOpsTranscript.subscribe(f.server.sessions, "test", sessionId).view.requests).toHaveLength(3));
    const requests = async () => (await f.client.request("team.get", { teamId: team.id })).members[0]!.requests;
    const [file, cmd, perms] = await requests();
    // This agent works in its task folder: paths there are plain, paths in the main project keep its folder name.
    const main = (name: string) => expect.stringMatching(new RegExp("^[^/]+/" + name.replace(".", "\\.") + "$"));
    expect(file).toEqual({ id: expect.any(String), title: "Review file changes", kind: "file_change", defaultToNo: false, allowDeny: true,
      reason: null, asksAccess: false, mainCopy: true, outsideFolders: false, changes: [{ kind: "add", path: main("added.ts") }, { kind: "delete", path: main("old.ts") },
        { kind: "modify", path: main("edit.ts") }, { kind: "move", path: main("move.ts"), movePath: "renamed.ts" }] });
    expect(cmd).toMatchObject({ kind: "command", command: "git status", defaultToNo: true, outsideFolders: false });
    expect(perms).toMatchObject({ id: expect.any(String), title: "Grant additional access", kind: "permissions", defaultToNo: false, outsideFolders: true });
    const answer = { sessionId, requestId: file!.id, response: { kind: "decision", decision: "deny" } } as const;
    await f.client.request("session.respond", answer);
    expect(await approval).toEqual({ decision: "decline" });
    await expect(f.client.request("session.respond", answer)).rejects.toMatchObject({ code: ErrorCode.RequestNotPending });
    expect((await requests()).map(r => r.id)).not.toContain(file!.id);
    await f.client.request("session.archive", { sessionId, archived: true });
    await expect(f.client.request("session.respond", { ...answer, requestId: cmd!.id })).rejects.toMatchObject({ code: ErrorCode.RequestNotPending });
    expect(await requests()).toEqual([]);
  });

  it("resolves relative paths from the session cwd and checks both move endpoints against both folders", () => {
    const dir = folder(), project = join(dir, "project"), task = join(dir, "task"), cwd = join(project, "src");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(task);
    symlinkSync(dir, join(project, "link"), "junction");
    const move = (path: string, movePath: string) => teamRequest(PendingRequest.parse({
      id: "m", kind: "file_change", turnId: "t", itemId: null, choices,
      changes: [{ path, movePath, kind: "update", diff: "" }],
    }), cwd, project, task);
    expect(move("../readme", "../../task/new/file")).toMatchObject({ outsideFolders: false });
    for (const outside of ["../../project-backup/file", "../../other", join(dir, "task-copy", "file"), "../link/new/file"]) {
      expect(move("a", outside)).toMatchObject({ outsideFolders: true });
      expect(move(outside, "b")).toMatchObject({ outsideFolders: true });
    }
    const command = PendingRequest.parse({ id: "c", kind: "command", turnId: null, itemId: null, choices,
      command: "git status", cwd: dir });
    expect(teamRequest(command, cwd)).toEqual({ id: "c", title: "Run a command", kind: "summary" });
    expect(teamRequest(command, cwd, project, task)).toMatchObject({ outsideFolders: true });
  });

  it("never shows a placeholder as the command, flags grantRoot, and omits tool input", () => {
    const project = folder(), base = { id: "r", turnId: null, itemId: null, reason: "why", defaultToNo: false, choices };
    const placeholder = teamRequest({ ...base, kind: "command", command: "Run a command", commandKnown: false, cwd: null }, project, project);
    expect(placeholder).toMatchObject({ kind: "command", command: "", reason: "why" });
    const grant = teamRequest({ ...base, kind: "file_change", changes: [], grantRoot: project }, project, project);
    expect(grant).toMatchObject({ kind: "file_change", asksAccess: true });
    const tool = teamRequest({ ...base, kind: "tool", name: "q", title: "Query", input: { sql: "x".repeat(200) } }, project, project);
    expect(tool).toMatchObject({ kind: "tool", hasDetails: true });
    expect(tool).not.toHaveProperty("inputSummary");
    const access = teamRequest({ ...base, kind: "command", command: "curl example.com", grantsAccess: true, cwd: null }, project, project);
    expect(access).toMatchObject({ kind: "command", asksAccess: true });
    // A command that names the main copy as its folder, from a member in a task folder, goes to chat.
    const task = folder();
    const run = (cwd: string | null) => teamRequest({ ...base, kind: "command", command: "git reset --hard", cwd }, project, project, task);
    expect(run(project)).toMatchObject({ mainCopy: true });
    expect(run(task)).toMatchObject({ mainCopy: false });
    expect(run(null)).toMatchObject({ mainCopy: false });
  });
});
