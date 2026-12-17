import type { TerretClient } from "@terret/client-sdk";
import { expect, it, onTestFinished, vi } from "vitest";
import { useConnection } from "../src/renderer/state/connection.ts";
import { emptyDraft } from "../src/renderer/shell/composer-input.ts";
import { runComposerCommand } from "../src/renderer/shell/use-composer-shell.ts";
import { draftStore, setDrafts } from "../src/renderer/state/composer-drafts.ts";
import { beginSessionCreation } from "../src/renderer/state/navigation.ts";
import { useWorkspace } from "../src/renderer/state/workspace.ts";

it.each(["claude", "codex"])("keeps the %s worktree choices for a retry and clears them for the next session", async harness => {
  const connection = useConnection.getState(), workspace = useWorkspace.getState();
  onTestFinished(() => { vi.unstubAllGlobals(); useConnection.setState(connection, true); useWorkspace.setState(workspace, true); });
  const request = vi.fn().mockRejectedValueOnce(new Error("Branch already exists")).mockResolvedValue({ id: "new-session" });
  useConnection.setState({ client: { request } as unknown as TerretClient });
  const path = "C:/project";
  useWorkspace.setState({ projects: [{ id: "project", name: "Project", path, createdAt: 1 }] });
  const confirmAddFolder = vi.fn();
  vi.stubGlobal("window", { terret: { confirmAddFolder } });
  workspace.newSession("project");
  const worktree = { baseBranch: "refs/remotes/origin/topic", branchName: "feature/topic" };
  workspace.updateDraft({ workspace: "worktree", harness, worktree });
  const send = () => workspace.startSession([{ type: "text", text: "Start here" }]);
  await expect(send()).rejects.toThrow("Branch already exists");
  expect(confirmAddFolder).not.toHaveBeenCalled();
  expect(draftStore.getState().launch.worktree).toEqual(worktree);
  const corrected = { ...worktree, branchName: "feature/revised" };
  workspace.updateDraft({ worktree: corrected });
  await send();
  expect(request).toHaveBeenLastCalledWith("session.create", expect.objectContaining({ harness, workspace: "worktree", worktree: corrected }));
  expect(draftStore.getState().launch.worktree).toBeUndefined();
});

it("records a created session after navigation without reclaiming the selection or resetting the launch choices", async () => {
  const connection = useConnection.getState(), workspace = useWorkspace.getState();
  onTestFinished(() => { useConnection.setState(connection, true); useWorkspace.setState(workspace, true); });
  const created = Promise.withResolvers<{ id: string }>();
  const request = vi.fn(() => created.promise);
  useConnection.setState({ client: { request } as unknown as TerretClient });
  draftStore.setState({ launch: { projectId: null, harness: "claude", mode: "acceptEdits" } });
  const intent = beginSessionCreation();
  workspace.select("other");
  const starting = workspace.startSession(undefined, undefined, intent);
  created.resolve({ id: "created" });
  await expect(starting).resolves.toBe("created");
  expect(useWorkspace.getState()).toMatchObject({ selectedSessionId: "other",
    sessions: { created: { id: "created" } } });
  expect(draftStore.getState().launch.mode).toBe("acceptEdits");
});

it("moves only the submitted shell draft when edits land during creation", async () => {
  const connection = useConnection.getState(), workspace = useWorkspace.getState(), drafts = draftStore.getState();
  onTestFinished(() => { useConnection.setState(connection, true); useWorkspace.setState(workspace, true); draftStore.setState(drafts, true); });
  const created = Promise.withResolvers<{ id: string }>();
  const request = vi.fn().mockReturnValueOnce(created.promise).mockResolvedValueOnce(undefined);
  const client = { request } as unknown as TerretClient;
  useConnection.setState({ client });
  draftStore.setState({ launch: { projectId: null, harness: "claude" } });
  const original = { ...emptyDraft, text: "!echo first", terminalSelections: [{ text: "submitted selection" }] };
  setDrafts({ new: original });
  const running = runComposerCommand(client, "new", original);
  setDrafts({ new: { ...original, text: "Next prompt", terminalSelections: [...original.terminalSelections, { text: "later selection" }] } });
  workspace.select("other");
  created.resolve({ id: "created" });
  await running;
  expect(useWorkspace.getState().selectedSessionId).toBe("other");
  expect(request).toHaveBeenLastCalledWith("terminal.command.run", { sessionId: "created", command: "echo first" });
  expect(draftStore.getState().drafts).toMatchObject({
    new: { text: "Next prompt", terminalSelections: [{ text: "later selection" }] },
    created: { text: "", terminalSelections: [{ text: "submitted selection" }] },
  });
});

it("shares a project Git request and preserves worktree choices when it fails", async () => {
  const connection = useConnection.getState(), workspace = useWorkspace.getState();
  onTestFinished(() => { useConnection.setState(connection, true); useWorkspace.setState(workspace, true); });
  const result = Promise.withResolvers<never>();
  const request = vi.fn(() => result.promise);
  useConnection.setState({ state: "open", client: { request } as unknown as TerretClient });
  draftStore.setState({ launch: { projectId: "project", harness: "claude", workspace: "worktree" } });
  const first = workspace.loadGit("project");
  expect(workspace.loadGit("project")).toBe(first);
  result.reject(new Error("Git unavailable"));
  await first;
  expect(request).toHaveBeenCalledOnce();
  expect(draftStore.getState().launch.workspace).toBe("worktree");
  expect(useWorkspace.getState()).toMatchObject({ gitErrors: { project: "Git unavailable" } });
});
