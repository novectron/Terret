import type { StateCreator } from "zustand";
import type { WorkspaceStore } from "./workspace.ts";
import { useConnection, client } from "./connection.ts";
import { needsSandboxSetup, type DraftLaunch, type HarnessProbe, isHarnessReady, resolveDefaults } from "@terret/protocol";
import { confirmFolder, trustFolder } from "./folder-trust.ts";
import { draftStore } from "./composer-drafts.ts";
import { requestNewSessionFocus } from "./focus-new-session.ts";
import { catalogKey } from "./catalogs.ts";

// A slow native import must not take focus back after another navigation.
export const probeRequests = new Map<string, symbol>();
export let navigation = 0;
let newSessionFocus: AbortController | undefined;

function navigate() {
  newSessionFocus?.abort();
  return ++navigation;
}
export type NewSessionIntent = { draft: DraftLaunch; navigation: number };

export function beginSessionCreation(): NewSessionIntent {
  return { draft: draftStore.getState().launch, navigation: navigate() };
}

function eligibleProbe(probe: HarnessProbe | undefined) {
  return !!probe && isHarnessReady(probe) && probe.versionStatus !== "below-minimum";
}

/** Preserve an authored draft. A blank one follows the most recently used ready solo harness. */
export function preferredDraft(state: WorkspaceStore, draft = draftStore.getState().launch): DraftLaunch {
  const { harnesses, probes, sessions } = state;
  const content = draftStore.getState().drafts.new;
  if (draft.harnessChosen || content?.text || content?.attachments.length || content?.goal || content?.plan ||
      content?.reviewComments?.length || content?.terminalSelections?.length) return draft;
  const project = state.projects.find(p => p.id === draft.projectId);
  const ready = harnesses.filter(({ id, capabilities }) => {
    const probe = probes[id];
    if (!eligibleProbe(probe)) return false;
    const cwd = project?.path ?? "";
    if (state.catalogs[catalogKey(id, cwd)]?.error) return false;
    const catalog = state.catalog(id, cwd);
    const presentation = capabilities.presentation;
    if (!presentation?.sandbox || !needsSandboxSetup(catalog?.windowsSandbox)) return true;
    const { mode } = resolveDefaults(id, draft, project?.defaults, useConnection.getState().settings?.defaults, catalog);
    return (mode ?? catalog.defaultMode ?? presentation.defaultPermission) === presentation.sandbox.exemptMode;
  });
  const candidates = ready.length ? ready : harnesses;
  const recent = Object.values(sessions).filter(s => !s.teamMember && !s.team && candidates.some(h => h.id === s.harness))
    .sort((a, b) => b.updatedAt - a.updatedAt)[0];
  const harness = recent?.harness ?? ready[0]?.id ?? draft.harness;
  return harness === draft.harness ? draft : { ...draft, harness };
}

/** Only a competing sandboxed CLI needs its project catalog before automatic selection. */
export function selectionCatalog(state: WorkspaceStore) {
  const candidates = state.harnesses.filter(({ id }) => eligibleProbe(state.probes[id]));
  const draft = draftStore.getState().launch;
  if (draft.harnessChosen || candidates.length < 2) return;
  const cwd = state.projects.find(p => p.id === draft.projectId)?.path ?? "";
  const loads = candidates.filter(h => h.capabilities.presentation?.sandbox).map(h => state.ensureCatalog(h.id, cwd));
  if (loads.some(Boolean)) return Promise.all(loads);
}

export const navigationActions: StateCreator<WorkspaceStore, [], [], Pick<WorkspaceStore,
  "chooseFolder" | "openSynced" | "select" | "selectTeam" | "openScreen" | "newSession">> = (set, get) => ({
  async chooseFolder(pin = false) {
    const c = client();
    const path = await window.terret.pickFolder();
    if (!path || !await confirmFolder(c, path)) return null;
    const project = await c.request("project.add", { path, pin });
    set({ projects: [...get().projects.filter(p => p.id !== project.id), project]
      .sort((a, b) => Number(b.pinned) - Number(a.pinned) || a.name.localeCompare(b.name)) });
    get().newSession(project.id);
    return project;
  },

  async openSynced({ harness, nativeId, cwd, needsTrust }, menuIntent) {
    const attempt = menuIntent ? ++navigation : navigate();
    const c = client();
    const current = () => navigation === attempt && c === useConnection.getState().client && !menuIntent?.aborted;
    try {
      if (needsTrust && cwd && !await trustFolder(c, cwd, current)) return;
      const summary = await c.request("nativeSessions.open", { harness, nativeId });
      if (!current()) return;
      if (!get().sessions[summary.id]) set({ sessions: { ...get().sessions, [summary.id]: summary } });
      if (!menuIntent) get().select(summary.id);
      return summary.id;
    } catch (err) {
      if (current()) throw err;
    }
  },

  select(sessionId, requestId, messageTarget) {
    navigate();
    set({ selectedSessionId: sessionId, selectedTeamId: null, screen: null, selectedRequestId: requestId ?? null, messageTarget });
  },

  selectTeam(teamId) {
    navigate();
    set({ selectedSessionId: null, selectedTeamId: teamId, screen: null, selectedRequestId: null });
  },

  openScreen(screen, screenTarget) {
    navigate();
    set({ selectedSessionId: null, selectedTeamId: null, screen, screenTarget, selectedRequestId: null });
  },

  newSession(projectId = draftStore.getState().launch.projectId) {
    navigate();
    newSessionFocus = new AbortController();
    const draft = { ...draftStore.getState().launch, projectId, worktree: undefined, ...(projectId !== draftStore.getState().launch.projectId && { workspace: undefined }) };
    draftStore.setState({ launch: preferredDraft(get(), draft) });
    set({ selectedSessionId: null, selectedTeamId: null, screen: null, selectedRequestId: null,
      ...(probeRequests.size && { probesChecked: false }) });
    requestNewSessionFocus(newSessionFocus.signal);
    void get().selectPreferredDraft(true);
  },
});
