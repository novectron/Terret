import "./layout-tokens.ts";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { useWorkspace } from "./state/workspace.ts";
import { restoreAppearance } from "./state/appearance.ts";
import { watchDrafts } from "./state/draft-sync.ts";
import { watchBrowser } from "./state/browser.ts";
import { App } from "./App.tsx";
import "@fontsource-variable/noto-sans/wght.css";
import "@fontsource-variable/noto-sans/wght-italic.css";
import "./ui/tokens.css";
import "./ui/palettes.css";
import "./ui/base.css";
import "./ui/primitives.css";
import "./ui/popover.css";
import "./transcript/transcript.css";
import "./panels/panels.css";
import "./shell/shell.css";
import "./teams/teams.css";
import "./teams/work.css";

watchDrafts();
watchBrowser();

// Register navigation before reporting selection so a cold notification click reaches this window.
window.terret.onOpenSession(id => useWorkspace.getState().select(id));
window.terret.selectedSession(useWorkspace.getState().selectedSessionId);
useWorkspace.subscribe((state, previous) => {
  if (state.selectedSessionId !== previous.selectedSessionId) window.terret.selectedSession(state.selectedSessionId);
});

// Match the window background before React mounts to avoid a flash.
document.documentElement.dataset.theme = matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
restoreAppearance();
// Apply reduced motion during startup too, before the desktop appearance request returns.
document.documentElement.dataset.reducedMotion = String(matchMedia("(prefers-reduced-motion: reduce)").matches);

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

