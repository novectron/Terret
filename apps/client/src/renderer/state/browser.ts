import { create } from "zustand";
import type { BrowserPrompt } from "@terret/protocol";
import { useUi } from "./ui.ts";
import { useWorkspace } from "./workspace.ts";

export const useBrowserActivity = create<Record<string, BrowserPrompt | "allowed" | undefined>>(() => ({}));

export function watchBrowser() {
  window.terret.onBrowser(state => {
    const activity = state.pending ?? (state.access === "allowed" ? "allowed" : undefined);
    if (useBrowserActivity.getState()[state.sessionId] !== activity)
      useBrowserActivity.setState({ [state.sessionId]: activity });
  });
  useUi.subscribe((next, previous) => {
    const id = useWorkspace.getState().selectedSessionId;
    if (id && previous.panelOpen && previous.panelTab === "browser" && !next.panelOpen && useBrowserActivity.getState()[id])
      void window.terret.browser(id, { type: "stop" }).catch(() => {});
  });
}
