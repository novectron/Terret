import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

export type TerminalTab = {
  key: string; title: string; command?: string[]; launchId?: string; terminalId?: string;
  cwd?: string; note?: string; attachOnly?: boolean;
};
export type TerminalLayout = { tabs: TerminalTab[]; visible: string[]; active: string | null; next: number };

export function terminalScope(sessionId: string | null, projectId?: string | null) {
  return sessionId ? `session:${sessionId}` : projectId ? `project:${projectId}` : "new";
}

export function firstTerminal(scope: string): TerminalLayout {
  return { tabs: [{ key: scope, title: "Shell 1" }], visible: [scope], active: scope, next: 2 };
}

export function selectTab(layout: TerminalLayout, key: string): TerminalLayout {
  const visible = layout.visible.includes(key) ? layout.visible
    : layout.visible.length ? layout.visible.map(k => k === layout.active ? key : k) : [key];
  return { ...layout, active: key, visible };
}

export function openTab(layout: TerminalLayout, tab: TerminalTab, split = false): TerminalLayout {
  const tabs = layout.tabs.some(t => t.key === tab.key) ? layout.tabs.map(t => t.key === tab.key ? tab : t) : [...layout.tabs, tab];
  const next = { ...layout, tabs };
  if (split && layout.active) return { ...next, active: tab.key, visible: [layout.active, tab.key] };
  return selectTab(next, tab.key);
}

export function addShell(layout: TerminalLayout, split: boolean): TerminalLayout {
  const tab = { key: crypto.randomUUID(), title: `Shell ${layout.next}` };
  return { ...openTab(layout, tab, split), next: layout.next + 1 };
}

export function removeTab(layout: TerminalLayout, key: string): TerminalLayout {
  const tabs = layout.tabs.filter(t => t.key !== key);
  const visible = layout.visible.filter(k => k !== key);
  if (!visible.length && tabs.length) visible.push(tabs[tabs.length - 1]!.key);
  const active = key === layout.active ? visible[0] ?? null : layout.active;
  return { ...layout, tabs, visible, active };
}

type LayoutStore = {
  layouts: Record<string, TerminalLayout>;
  update(scope: string, change: (layout: TerminalLayout) => TerminalLayout): void;
};

/** The window keeps the arrangement and the process each tab should reattach to across server restarts. */
export const useTerminalLayouts = create<LayoutStore>()(persist(set => ({
  layouts: {},
  update: (scope, change) => set(s => ({ layouts: { ...s.layouts, [scope]: change(s.layouts[scope] ?? firstTerminal(scope)) } })),
}), { name: "terret.terminal-layouts", storage: createJSONStorage(() => sessionStorage), partialize: s => ({ layouts: s.layouts }) }));
