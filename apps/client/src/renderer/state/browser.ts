import { create } from "zustand";
import { useUi } from "./ui.ts";
import { useWorkspace } from "./workspace.ts";

export const useBrowserActivity = create<Record<string, string | undefined>>(() => ({}));

export function watchBrowser() {
  window.terret.onBrowser(state => {
    const label = state.pending ? "Browser needs approval" : state.access === "allowed" ? "Browser control allowed" : undefined;
    if (useBrowserActivity.getState()[state.sessionId] !== label)
      useBrowserActivity.setState({ [state.sessionId]: label });
  });
  useUi.subscribe((next, previous) => {
    const id = useWorkspace.getState().selectedSessionId;
    if (id && previous.panelOpen && !next.panelOpen && useBrowserActivity.getState()[id])
      void window.terret.browser(id, { type: "stop" }).catch(() => {});
  });
}
