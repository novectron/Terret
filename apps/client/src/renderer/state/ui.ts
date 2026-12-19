import type { ParamsOf } from "@terret/protocol";
import { openTab, useTerminalLayouts, type TerminalTab } from "./terminal-layout.ts";
import { create } from "zustand";
import { persist } from "zustand/middleware";

export type TeamFile = ParamsOf<"team.readFileRef">;

/** Window layout state; per-machine UI preference, so it lives in localStorage, not the server. */
type UiStore = {
  sessionMenu: { id: string; anchor: HTMLElement; opener: HTMLElement } | null;
  sidebarOpen: boolean;
  archivedTeams: string[];
  setTeamArchived(id: string, archived: boolean): void;
  panelOpen: boolean;
  /** The ID of a chat panel. See ChatPanels. */
  panelTab: string;
  /** The panel covers the conversation until it is restored or closed. */
  panelExpanded: boolean;
  /** What the open team shows in its panel. */
  teamPanel: { file: TeamFile } | { flagId: string } | { taskId: string } | { agentId: string } | null;
  setTeamPanel(panel: UiStore["teamPanel"]): void;
  /** A width the user dragged the right panel to; null keeps the default. */
  panelWidth: number | null;
  setPanelWidth(width: number | null): void;
  settingsOpen: boolean;
  settingsTab?: "Updates" | "Harnesses";
  keptWorktree: { path: string | null; deleted: boolean; warning?: string } | null;
  browser: { projectId?: string } | null;
  setBrowser(browser: UiStore["browser"]): void;
  teamSheet: { projectId: string; sessionId?: string; suggestion?: import("@terret/protocol").TeamSuggestionItem } | null;
  setTeamSheet(sheet: UiStore["teamSheet"]): void;
  modelReadiness?: { target: string; reason: string };
  /** Serialized changesKey, or null for the latest turn. */
  changesTarget: string | null;
  file: { childId?: string; sessionId: string; path: string; line: number } | null;
  activeChild: { sessionId: string; childId: string } | null;
  showChild(sessionId: string, childId: string): void;
  showFile(sessionId: string, path: string, line?: number, childId?: string): void;
  toggleSidebar(): void;
  togglePanel(tab?: string): void;
  openPanel(tab: string): void;
  setSettingsOpen(open: boolean, tab?: UiStore["settingsTab"]): void;
  showChanges(target: string | null): void;
  openTerminal(scope: string, t: TerminalTab): void;
};

export const useUi = create<UiStore>()(
  persist(
    (set, get) => ({
      sessionMenu: null,
      sidebarOpen: true,
      archivedTeams: [],
      setTeamArchived: (id, archived) => set(s => ({ archivedTeams: archived
        ? [...s.archivedTeams, id] : s.archivedTeams.filter(team => team !== id) })),
      panelOpen: false,
      panelTab: "details",
      panelExpanded: false,
      teamPanel: null,
      setTeamPanel: (teamPanel) => set({ teamPanel }),
      panelWidth: null,
      setPanelWidth: (panelWidth) => set({ panelWidth }),
      settingsOpen: false,
      keptWorktree: null,
      browser: null,
      setBrowser: (browser) => set({ browser }),
      teamSheet: null,
      setTeamSheet: (teamSheet) => set({ teamSheet }),
      changesTarget: null,
      file: null,
      activeChild: null,
      showChild: (sessionId, childId) => set({ activeChild: { sessionId, childId }, panelOpen: true, panelTab: "subagents" }),
      showFile: (sessionId, path, line = 1, childId) => set({ file: { sessionId, path, line, childId }, panelOpen: true, panelTab: "files" }),
      toggleSidebar: () => set({ sidebarOpen: !get().sidebarOpen }),
      togglePanel: (tab) => {
        const { panelOpen, panelTab } = get();
        if (tab && tab !== panelTab) return set({ panelOpen: true, panelTab: tab });
        set({ panelOpen: !panelOpen, panelExpanded: false });
      },
      openPanel: (tab) => set({ panelOpen: true, panelTab: tab }),
      setSettingsOpen: (settingsOpen, settingsTab) => set({ settingsOpen, settingsTab }),
      showChanges: (target) => set({ changesTarget: target, panelOpen: true, panelTab: "changes" }),
      openTerminal: (scope, tab) => {
        useTerminalLayouts.getState().update(scope, layout => openTab(layout, tab));
        set({ panelOpen: true, panelTab: "terminal" });
      },
    }),
    {
      name: "terret.ui",
      partialize: ({ sidebarOpen, panelOpen, panelTab, panelWidth, archivedTeams }) => ({ sidebarOpen, panelOpen, panelTab, panelWidth, archivedTeams }),
    },
  ),
);
