import type { StateCreator } from "zustand";
import type { WorkspaceStore } from "./workspace.ts";
import { client } from "./connection.ts";
import { type SessionSummary, type DraftLaunch, type UserInput, DraftContent, mergeAdapterOptions } from "@terret/protocol";
import { trustFolder } from "./folder-trust.ts";
import { composerAdapter } from "./composer-adapters.ts";
import { flushDrafts } from "./draft-sync.ts";
import { draftStore, restoreComposerInput, stageGoal } from "./composer-drafts.ts";
import { showPendingPrompt } from "./pending-prompts.ts";
import { navigation, beginSessionCreation } from "./navigation.ts";

function createSession({ projectId, harness, harnessChosen, workspace, worktree, continuation, ...draft }: DraftLaunch, input?: UserInput, dispatchId?: string) {
  return client().request("session.create", { projectId, harness, draft, input, dispatchId, continuation,
    workspace: projectId ? workspace : "local", worktree: projectId ? worktree : undefined });
}

let firstGoal: { draft: DraftLaunch; navigation: number; created: Promise<SessionSummary>; pending: boolean } | undefined;

export const launchActions: StateCreator<WorkspaceStore, [], [], Pick<WorkspaceStore,
  "updateDraft" | "startSession" | "startWithGoal" | "startGoal" | "forkSession">> = (set, get) => ({
  updateDraft(patch) {
    const prev = draftStore.getState().launch;
    const base = patch.harness && patch.harness !== prev.harness
      ? { projectId: prev.projectId, harness: patch.harness, workspace: prev.workspace, continuation: prev.continuation } : prev;
    const nextOptions = patch.harness && patch.harness !== prev.harness
      ? patch.adapterOptions : mergeAdapterOptions(base.adapterOptions, patch.adapterOptions);
    const draft = { ...base, ...patch };
    if (nextOptions) draft.adapterOptions = nextOptions;
    else delete draft.adapterOptions;
    if (Object.keys(patch).some(key => !["projectId", "workspace", "worktree"].includes(key))) draft.harnessChosen = true;
    if (patch.effort !== undefined) draft.useCliEffort = patch.effort === null ? true : undefined;
    if (draft.projectId !== prev.projectId && !patch.workspace) draft.workspace = undefined;
    if (!draft.projectId || draft.workspace === "local" || draft.projectId !== prev.projectId) draft.worktree = undefined;
    if (draft.harness !== prev.harness || draft.projectId !== prev.projectId || draft.workspace !== prev.workspace || draft.worktree !== prev.worktree) {
      firstGoal = undefined;
    }
    draftStore.setState({ launch: draft });
    if (draft.projectId !== prev.projectId) void get().selectPreferredDraft(true);
  },

  async startSession(input, onCreated, { draft, navigation: attempt } = beginSessionCreation()) {
    const project = get().projects.find(p => p.id === draft.projectId);
    if (project?.discovered && !await trustFolder(client(), project.path, () => attempt === navigation)) return;
    const dispatchId = input?.length ? draft.continuation?.requestId ?? crypto.randomUUID() : undefined;
    if (draft.continuation) await flushDrafts();
    const summary = await createSession(draft, input, dispatchId);
    if (input?.length && dispatchId) showPendingPrompt(summary.id, input, dispatchId);
    set({ sessions: { ...get().sessions, [summary.id]: get().sessions[summary.id] ?? summary } });
    onCreated?.(summary.id);
    if (attempt === navigation) {
      get().select(summary.id);
      if (draft === draftStore.getState().launch) draftStore.setState({ launch: { projectId: draft.projectId, harness: draft.harness } });
    }
    return summary.id;
  },

  async startWithGoal(input, content, sessionId, commandOutputIds, intent = sessionId ? undefined : beginSessionCreation()) {
    const launch = intent?.draft ?? draftStore.getState().launch;
    const { harnessChosen, ...target } = launch;
    if (launch.continuation && !sessionId) throw new Error("Send the switch before adding a goal.");
    const goal = content.goal!;
    const attempt = intent?.navigation;
    const connection = client();
    const project = get().projects.find(p => p.id === launch.projectId);
    if (!sessionId && project?.discovered && !await trustFolder(connection, project.path, () => attempt === navigation)) return null;
    await flushDrafts();
    const receipt = await connection.request("session.startWithGoal", { target: sessionId ? { sessionId } : target,
      input, commandOutputIds, goal, content: DraftContent.parse(content) });
    const session = receipt.session;
    set({ sessions: { ...get().sessions, [session.id]: session } });
    if (!sessionId && attempt === navigation) {
      get().select(session.id);
      if (draftStore.getState().launch === launch) draftStore.setState({ launch: { projectId: launch.projectId, harness: launch.harness } });
    }
    return { sessionId: session.id, content: { ...receipt.content, goal } };
  },

  async startGoal(objective, sessionId, tokenBudget) {
    const draft = draftStore.getState().launch;
    const harness = sessionId ? get().sessions[sessionId]?.harness : draft.harness;
    const adapter = composerAdapter(get().harnesses.find(h => h.id === harness));
    if (adapter.goal?.stageFirstPrompt) {
      stageGoal(sessionId ?? "new", objective, tokenBudget);
      await flushDrafts();
      return;
    }
    if (sessionId) {
      if (adapter.goal) await client().request("session.updateGoal", { sessionId, patch: adapter.goal.patch(objective) });
      return;
    }
    adapter.goal?.validateObjective(objective);
    const connection = client();
    if (!firstGoal || firstGoal.navigation !== navigation) {
      const target = navigation;
      const project = get().projects.find(p => p.id === draft.projectId);
      if (project?.discovered && !await trustFolder(connection, project.path, () => target === navigation)) return;
      if (firstGoal?.navigation !== navigation)
        firstGoal = { draft, navigation, created: createSession(draft), pending: false };
    }
    const attempt = firstGoal;
    if (attempt.pending) throw new Error("The goal is already being set.");
    attempt.pending = true;
    const session = await attempt.created.catch(err => {
      if (firstGoal === attempt) firstGoal = undefined;
      throw err;
    });
    set({ sessions: { ...get().sessions, [session.id]: get().sessions[session.id] ?? session } });
    try {
      if (attempt.draft !== draft) {
        const { projectId, harness, harnessChosen, worktree, workspace, useCliEffort, ...settings } = draft;
        const patch = Object.fromEntries(Object.entries(settings).filter(([key, value]) => value !== attempt.draft[key as keyof DraftLaunch]));
        if (Object.keys(patch).length) await connection.request("session.updateSettings", { sessionId: session.id, patch });
        attempt.draft = draft;
      }
      await connection.request("session.updateGoal", { sessionId: session.id, patch: { objective } });
    } finally { attempt.pending = false; }
    if (firstGoal !== attempt || navigation !== attempt.navigation) return;
    firstGoal = undefined;
    draftStore.setState({ launch: { projectId: draft.projectId, harness: draft.harness } });
    get().select(session.id);
  },

  async forkSession(sessionId, point, input, childId) {
    const child = await client().request("session.fork", { sessionId, point, childId });
    if (input) restoreComposerInput(child, input, get().harnesses.find(h => h.id === child.harness)?.capabilities.presentation?.input);
    set({ sessions: { ...get().sessions, [child.id]: child } });
    if (get().selectedSessionId === sessionId) get().select(child.id);
    return child.id;
  },
});
