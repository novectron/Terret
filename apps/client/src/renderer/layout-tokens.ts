import { TITLEBAR } from "../shared/bridge.ts";
import { CONVERSATION_MIN, PANEL_MIN } from "./shell/inspector-sizing.ts";

const style = document.documentElement.style;
style.setProperty("--titlebar-height", TITLEBAR.height + "px");
style.setProperty("--label-light", TITLEBAR.symbols.light);
style.setProperty("--label-dark", TITLEBAR.symbols.dark);
style.setProperty("--bg-window-light", TITLEBAR.background.light);
style.setProperty("--bg-window-dark", TITLEBAR.background.dark);
style.setProperty("--panel-min", PANEL_MIN + "px");
style.setProperty("--conversation-min", CONVERSATION_MIN + "px");
