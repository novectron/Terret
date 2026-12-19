import { create } from "zustand";
import { useUi } from "./ui.ts";
import { useWorkspace } from "./workspace.ts";

export const useBrowserActivity = create<Record<string, "pending" | "allowed" | undefined>>(() => ({}));

export function watchBrowser() {
  window.terret.onBrowser(state => {
    const activity = state.pending ? "pending" : state.access === "allowed" ? "allowed" : undefined;
    if (useBrowserActivity.getState()[state.sessionId] !== activity)
      useBrowserActivity.setState({ [state.sessionId]: activity });
  });
  useUi.subscribe((next, previous) => {
    const id = useWorkspace.getState().selectedSessionId;
    if (id && previous.panelOpen && !next.panelOpen && useBrowserActivity.getState()[id])
      void window.terret.browser(id, { type: "stop" }).catch(() => {});
  });
}
