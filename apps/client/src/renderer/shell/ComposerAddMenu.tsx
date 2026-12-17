import { IconButton } from "../ui/primitives.tsx";
import { Ellipsis, FilePenLine, Folder, Lightbulb, Paperclip, Plus, Target } from "lucide-react";
import { useState, type ComponentProps } from "react";
import { Menu, Popover, SubmenuPage, type MenuItem } from "../ui/Popover.tsx";
import { PermissionIcon, PermissionList } from "./ModePicker.tsx";
import type { HostAction } from "./composer-commands.ts";

type Action = MenuItem<string> & { run?(): void };

export function ComposerAddMenu({ compact, permission, interrupt, history, sideQuestion, editor, attach, workspace, resources, host, planMode, sending, runHost }: {
  compact: boolean;
  permission: Omit<ComponentProps<typeof PermissionList>, "close">;
  interrupt?: { enabled: boolean; run(): void };
  history?(): void; sideQuestion?(): void; editor?: { enabled: boolean; run(): void };
  attach?(): void; workspace?: { kind: "launch" | "folders"; run(): void }; resources?(): void;
  host: readonly HostAction[]; planMode?: boolean; sending: boolean; runHost(action: HostAction): void;
}) {
  const [anchor, setAnchor] = useState<HTMLButtonElement>();
  const showPermissions = compact && !!anchor;
  const back = (restoreFocus: boolean) => {
    setAnchor(undefined);
    if (restoreFocus) requestAnimationFrame(() => anchor?.focus({ preventScroll: true }));
  };
  const items: Action[] = [
    ...(compact && permission.modes.length ? [{ id: "permissions", label: "Permissions", submenu: true,
      icon: <PermissionIcon icon={permission.mode ? permission.icons?.[permission.mode] ?? "lock" : undefined} />, description: permission.label }] : []),
    ...(compact && interrupt ? [{ id: "interrupt", label: "Interrupt and send", disabled: !interrupt.enabled, run: interrupt.run }] : []),
    ...(history ? [{ id: "history", label: "Search prompt history", badge: "Ctrl+R", run: history }] : []),
    ...(sideQuestion ? [{ id: "sideQuestion", label: "Ask a side question", badge: "Ctrl+;", run: sideQuestion }] : []),
    ...(editor ? [{ id: "editor", label: "Edit in external editor",
      icon: <FilePenLine size={14} />, disabled: !editor.enabled, run: editor.run }] : []),
    ...(attach ? [{ id: "attach", label: "Attach files", icon: <Paperclip size={14} />, run: attach }] : []),
    ...(workspace ? [workspace.kind === "launch"
      ? { id: "launch", label: "Launch options…", run: workspace.run }
      : { id: "folders", label: "Workspace folders…", icon: <Folder size={14} />, run: workspace.run }] : []),
    ...(resources ? [{ id: "resources", label: "MCP resources…", run: resources }] : []),
    ...host.filter(command => command.visible).map(command => ({
      id: command.name, label: command.label,
      icon: command.name === "goal" ? <Target size={14} /> : <Lightbulb size={14} />,
      selected: command.name === "plan" ? planMode : undefined,
      title: command.unavailable ?? command.description,
      disabled: !!command.unavailable || sending,
      run: () => runHost(command),
    })),
  ];
  return <Popover width={showPermissions ? 360 : 300} onOpenChange={open => { if (!open) back(false); }} trigger={({ open, toggle }) =>
    <IconButton className="composer-add" round label={compact ? "More" : "Add"} title={compact ? "More" : "Add"}
      aria-haspopup="menu" aria-expanded={open} onClick={toggle}>
      {compact ? <Ellipsis size={16} /> : <Plus size={16} />}
    </IconButton>}>
    {close => <>
      {showPermissions && <SubmenuPage anchor={anchor} close={back}>
        <button type="button" className="menu-item" onClick={() => back(true)}>Back to More</button>
        <PermissionList {...permission} close={close} />
      </SubmenuPage>}
      <div hidden={showPermissions}><Menu role="menu" header={compact ? "More" : "Add"} items={items} onSelect={(name, opener) => {
        if (name === "permissions") setAnchor(opener);
        else {
          close();
          items.find(item => item.id === name)?.run?.();
        }
      }} /></div>
    </>}
  </Popover>;
}
