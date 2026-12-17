import { binding } from "@terret/protocol";
import { PanelLeft } from "lucide-react";
import { useShortcutOverrides } from "../state/shortcuts.ts";
import { useUi } from "../state/ui.ts";
import { IconButton } from "../ui/primitives.tsx";

/** Brings the sidebar back. While that is hidden, the header of the open page takes its corner. */
export function SidebarToggle() {
  const overrides = useShortcutOverrides();
  const open = useUi(s => s.sidebarOpen);
  return !open && <div className="titlebar-leading no-drag">
    <IconButton icon={PanelLeft} label="Show sidebar" shortcut={binding("sidebar", overrides)} onClick={() => useUi.getState().toggleSidebar()} />
  </div>;
}
