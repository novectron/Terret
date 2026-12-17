import { errorText } from "../../shared/error-text.ts";
import type {
  ForkPoint,
  HarnessCatalog,
  HarnessInfo,
  HarnessProbe,
  DraftLaunch,
  Project,
  ProjectGit,
  SessionSummary,
  SyncedConversation,
  UserInput,
} from "@terret/protocol";
import { create } from "zustand";
import { useEffect } from "react";
import { CHATS_PROJECT_ID } from "@terret/protocol";
import { persist } from "zustand/middleware";
import { client, useConnection } from "./connection.ts";
import { type CatalogEntry, catalogKey, catalogActions } from "./catalogs.ts";
import { type NewSessionIntent, navigationActions, preferredDraft, selectionCatalog, probeRequests } from "./navigation.ts";
import { launchActions } from "./session-launch.ts";
import type { ComposerDraft } from "../shell/composer-input.ts";
import { draftStore } from "./composer-drafts.ts";

export type WorkspaceStore = {
  loaded: boolean;
  loadError?: string;
  probesChecked: boolean;
  harnesses: HarnessInfo[];
  probes: Record<string, HarnessProbe | undefined>;
  projects: Project[];
  sessions: Record<string, SessionSummary>;
  /** With no chat, team or screen open, the new-session screen shows. At most one of the three is set. */
  selectedSessionId: string | null;
  selectedTeamId: string | null;
  /** The ID of an open screen. See SCREENS. */
  screen: string | null;
  /** What the open screen should show first, such as a chat to select. */
  screenTarget?: string;
  selectedRequestId: string | null;
  messageTarget?: { sessionId: string; itemId: string; query: string };
  catalogs: Record<string, CatalogEntry | undefined>;
  /** Git facts per project (for the Local/Worktree choice). */
  git: Record<string, ProjectGit | undefined>;
  gitErrors: Record<string, string | undefined>;
  loadGit(projectId: string): Promise<void> | undefined;
  /** Marks catalogs for refresh without removing the choices currently on screen. */
  invalidateCatalogs(harness?: string, cwd?: string): void;

  load(): Promise<void>;
  selectPreferredDraft(waitForCatalog?: boolean): Promise<void>;
  refreshProbes(harness?: string, refresh?: boolean): Promise<HarnessProbe | undefined>;
  chooseFolder(pin?: boolean): Promise<Project | null>;
  /** Menu imports resolve the target without changing the selected transcript. */
  openSynced(native: Pick<SyncedConversation, "harness" | "nativeId"> & Partial<Pick<SyncedConversation, "cwd" | "needsTrust">>, menuIntent?: AbortSignal): Promise<string | undefined>;
  select(sessionId: string | null, requestId?: string, messageTarget?: WorkspaceStore["messageTarget"]): void;
  selectTeam(teamId: string): void;
  openScreen(id: string, target?: string): void;
  newSession(projectId?: string | null): void;
  updateDraft(patch: Partial<DraftLaunch>): void;
  startSession(input?: UserInput, onCreated?: (sessionId: string) => void, intent?: NewSessionIntent): Promise<string | undefined>;
  startWithGoal(input: UserInput, content: ComposerDraft, sessionId?: string, commandOutputIds?: string[], intent?: NewSessionIntent): Promise<{ sessionId: string; content: ComposerDraft } | null>;
  startGoal(objective: string, sessionId?: string, tokenBudget?: number | null): Promise<void>;
  forkSession(sessionId: string, point?: ForkPoint, input?: UserInput, childId?: string): Promise<string>;
  catalog(harness: string, cwd: string): HarnessCatalog | null;
  ensureCatalog(harness: string, cwd: string, sessionId?: string): Promise<void> | void;
};

let workspaceLoad = 0;
let draftSelection = 0;
const gitRequests = new Map<string, { client: ReturnType<typeof client>; promise: Promise<void> }>();

export const useWorkspace = create<WorkspaceStore>()(
  persist(
    (set, get, store) => ({
      ...catalogActions(set, get, store),
      ...navigationActions(set, get, store),
      ...launchActions(set, get, store),
      loaded: false,
      probesChecked: false,
      harnesses: [],
      probes: {},
      projects: [],
      sessions: {},
      selectedSessionId: null,
      selectedTeamId: null,
      screen: null,
      selectedRequestId: null,
      catalogs: {},
      git: {},
      gitErrors: {},

      loadGit(projectId) {
        const { client, state } = useConnection.getState();
        if (!client || state !== "open") return;
        const existing = gitRequests.get(projectId);
        if (existing?.client === client) return existing.promise;
        const current = () => gitRequests.get(projectId)?.client === client && useConnection.getState().client === client;
        const promise = client.request("project.git", { projectId }).then(info => {
          if (current()) set(s => ({ git: { ...s.git, [projectId]: info }, gitErrors: { ...s.gitErrors, [projectId]: undefined } }));
        }, error => {
          if (current()) set(s => ({ gitErrors: { ...s.gitErrors, [projectId]: errorText(error) } }));
        }).finally(() => { if (gitRequests.get(projectId)?.promise === promise) gitRequests.delete(projectId); });
        gitRequests.set(projectId, { client, promise });
        return promise;
      },

      async load() {
        const load = ++workspaceLoad;
        draftSelection++;
        probeRequests.clear();
        set({ loaded: false, probesChecked: false, loadError: undefined });
        get().invalidateCatalogs();
        const c = client();
        const lists = await Promise.all([
          c.request("harness.list"),
          c.request("project.list"),
          c.request("session.list", { includeArchived: true }),
        ]).catch((err: unknown) => {
          if (load === workspaceLoad && c === useConnection.getState().client)
            set({ loadError: errorText(err) });
        });
        if (!lists) return;
        const [harnesses, projects, sessions] = lists;
        if (load !== workspaceLoad || c !== useConnection.getState().client) return;
        const draft = draftStore.getState().launch;
        const harness = harnesses.some(h => h.id === draft.harness) ? draft.harness : harnesses[0]?.id ?? draft.harness;
        draftStore.setState({ defaultHarness: harnesses[0]?.id ?? "", launch: {
          ...(harness === draft.harness ? draft : { projectId: draft.projectId }), harness,
          ...(!projects.some(p => p.id === draft.projectId && !p.hidden) && { projectId: null, workspace: undefined, worktree: undefined }),
        } });
        set({
          loaded: true, probes: {},
          harnesses,
          projects,
          sessions: Object.fromEntries(sessions.map((s) => [s.id, s])),
        });
        const selected = get().selectedSessionId;
        if (selected && !sessions.some((s) => s.id === selected && !s.archived)) set({ selectedSessionId: null });
        await get().refreshProbes();
      },

      async selectPreferredDraft(waitForCatalog = false) {
        if (probeRequests.size || !get().loaded) return;
        const selection = ++draftSelection;
        const catalog = selectionCatalog(get());
        if (catalog) {
          if (waitForCatalog) set({ probesChecked: false });
          await catalog;
        }
        if (selection === draftSelection && !probeRequests.size && get().loaded) {
          draftStore.setState({ launch: preferredDraft(get()) });
          set({ probesChecked: true });
        }
      },

      async refreshProbes(harness, refresh) {
        const load = workspaceLoad;
        const c = client();
        const results = await Promise.all(
          get().harnesses.filter(h => !harness || h.id === harness).map(async (h) => {
            const request = Symbol();
            probeRequests.set(h.id, request);
            try {
              const probe = await c.request("harness.probe", { harness: h.id, refresh });
              if (probeRequests.get(h.id) !== request || c !== useConnection.getState().client) return;
              const previous = get().probes[h.id];
              if (probe.path !== previous?.path || probe.version !== previous?.version || probe.ready !== previous?.ready ||
                  probe.auth.state === "signed-in" && previous?.auth.state !== "signed-in") get().invalidateCatalogs(h.id);
              set({ probes: { ...get().probes, [h.id]: probe } });
              return probe;
            } catch {
              if (probeRequests.get(h.id) === request) set({ probes: { ...get().probes, [h.id]: undefined } });
            } finally {
              if (probeRequests.get(h.id) === request) probeRequests.delete(h.id);
            }
          }),
        );
        if (load === workspaceLoad && c === useConnection.getState().client) await get().selectPreferredDraft();
        return harness && results[0] === get().probes[harness] ? results[0] : undefined;
      },

    }),
    {
      name: "terret.workspace",
      version: 1,
      partialize: ({ selectedSessionId, selectedTeamId, screen }) => ({ selectedSessionId, selectedTeamId, screen }),
    },
  ),
);

export function useHarnessInfo(harness?: string) {
  return useWorkspace(s => s.harnesses.find(h => h.id === harness));
}

export function useCatalog(harness: string, cwd: string, enabled = true, sessionId?: string) {
  const entry = useWorkspace(s => s.catalogs[catalogKey(harness, cwd, sessionId)]);
  const ensure = useWorkspace(s => s.ensureCatalog);
  const connected = useConnection(s => s.state === "open");
  useEffect(() => { if (enabled && connected && harness) ensure(harness, cwd, sessionId); }, [enabled, connected, harness, cwd, sessionId, entry, ensure]);
  return entry;
}

/** Wires server notifications into the store. Called once per client. */
export function bindWorkspace(): () => void {
  const c = client();
  let registryRevision = 0;
  const refreshAgents = async () => {
    const revision = ++registryRevision;
    try {
      const harnesses = await c.request("harness.list");
      if (revision !== registryRevision || c !== useConnection.getState().client) return;
      const draft = draftStore.getState().launch;
      const fallback = harnesses[0]?.id;
      draftStore.setState({ defaultHarness: fallback ?? "", ...(fallback && !harnesses.some(h => h.id === draft.harness) &&
        { launch: { projectId: draft.projectId, harness: fallback } }) });
      useWorkspace.setState({ harnesses });
      await Promise.all(harnesses.filter(h => h.customAgent && !useWorkspace.getState().probes[h.id])
        .map(h => useWorkspace.getState().refreshProbes(h.id)));
    } catch (err) {
      if (revision === registryRevision) useWorkspace.setState({ loadError: errorText(err) });
    }
  };
  const offs = [
    c.on("session.updated", (s) => {
      useWorkspace.setState({ sessions: { ...useWorkspace.getState().sessions, [s.id]: s } });
    }),
    c.on("session.deleted", ({ sessionId }) => {
      const state = useWorkspace.getState();
      const sessions = { ...state.sessions };
      delete sessions[sessionId];
      useWorkspace.setState({ sessions, selectedSessionId: state.selectedSessionId === sessionId ? null : state.selectedSessionId });
    }),
    c.on("project.updated", ({ projects }) => {
      const ids = new Set([CHATS_PROJECT_ID, ...projects.map(p => p.id)]);
      const state = useWorkspace.getState();
      const sessions = Object.fromEntries(Object.entries(state.sessions).filter(([, s]) => ids.has(s.projectId)));
      // Keep the new-session draft pointing at a project that exists.
      const draft = draftStore.getState().launch;
      if (!projects.some(p => p.id === draft.projectId && !p.hidden))
        draftStore.setState({ launch: { ...draft, projectId: null, workspace: undefined, worktree: undefined } });
      useWorkspace.setState({ projects, sessions });
    }),
    c.on("harness.changed", ({ harness, cliChanged, registryChanged, cwd }) => {
      useWorkspace.getState().invalidateCatalogs(harness, cwd);
      if (cliChanged) {
        probeRequests.delete(harness);
        useWorkspace.setState(s => ({ probes: { ...s.probes, [harness]: undefined } }));
        if (registryChanged) void refreshAgents();
        else void useWorkspace.getState().refreshProbes(harness);
      }
    }),
  ];
  void useWorkspace.getState().load();
  return () => { registryRevision++; offs.forEach((off) => off()); };
}
