import { Button } from "../ui/primitives.tsx";
import { needsSandboxSetup, permissionDetails, type NativePermission, type SessionSettings, type ModeOption, type HarnessCatalog, type HarnessPresentation } from "@terret/protocol";
import { ChevronDown, Settings2, LockKeyhole, Pencil, ShieldCheck, ShieldOff } from "lucide-react";
import { Menu, Popover } from "../ui/Popover.tsx";

type DisplayMode = HarnessCatalog["defaultMode"];

export function permissionLabel(mode: DisplayMode, modes?: ModeOption[], inherited?: HarnessPresentation["inheritedPermissionLabel"]) {
  return modes?.find(option => option.id === mode)?.label ?? (inherited && mode === inherited.mode ? inherited.label : "Use CLI permissions");
}

type Permissions = {
  modes: ModeOption[]; mode: DisplayMode; label?: string; icons?: HarnessPresentation["permissionIcons"];
  sandbox?: NonNullable<HarnessPresentation["sandbox"]> & { readiness: NonNullable<HarnessCatalog["windowsSandbox"]> };
  report?: SessionSettings["permissionReport"];
  choice?: NativePermission;
  profiles?: NonNullable<HarnessCatalog["launch"]>["permissionProfiles"];
  onChange(mode: SessionSettings["mode"]): void; onSetup?(): void;
  onProfile?(id: string): void; onCustom?(): void;
};

export function ModePicker(props: Permissions) {
  const { modes, mode } = props;
  const current = modes.find(m => m.id === mode);
  const label = props.label ?? props.report?.label ?? permissionLabel(mode, modes);
  return <Popover width={360} trigger={({ open, toggle }) =>
    <Button className="composer-picker permission-trigger" aria-expanded={open} aria-haspopup="menu"
      onClick={toggle} disabled={!modes.length}
      aria-description={[...permissionDetails(props.report), current?.disabledReason].filter(Boolean).join(". ") || undefined}
      title={props.report?.note ?? (current ? current.disabledReason ?? `Permissions: ${current.label}. ${current.description}` : label)}>
      <PermissionIcon icon={mode ? props.icons?.[mode] ?? "lock" : undefined} /><span>{label}</span><ChevronDown size={12} />
    </Button>}>
    {close => <PermissionList {...props} close={close} />}
  </Popover>;
}

const icons = { settings: Settings2, lock: LockKeyhole, edit: Pencil, shield: ShieldCheck, unrestricted: ShieldOff };

export function PermissionIcon({ icon = "settings" }: { icon?: keyof typeof icons }) {
  const Icon = icons[icon];
  return <Icon size={14} strokeWidth={1.75} className={icon === "unrestricted" ? "permission-risk" : "permission-icon"} />;
}

export function PermissionList({ modes, sandbox, icons, mode, choice, report, profiles, onChange, onSetup, onProfile, onCustom, close }: Permissions & { close(): void }) {
  const setup = sandbox && needsSandboxSetup(sandbox.readiness) ? sandbox.messages[sandbox.readiness] : undefined;
  return <Menu focusDisabled header={sandbox ? "Permissions · " + sandbox.messages[sandbox.readiness] : "Permissions"}
    // The active permissions get their own row only when they match no preset; a preset row already says what it does.
    items={[...(report?.note || mode === "custom" && !!report?.details?.length ? [{
      id: "report", label: report?.label ?? "Active permissions",
      description: permissionDetails(report).join(" · "),
      disabled: true,
    }] : []),
      ...modes.map(m => ({ id: m.id, label: m.label,
        description: m.disabledReason ?? m.description,
        selected: m.id === mode, icon: <PermissionIcon icon={icons?.[m.id] ?? "lock"} />,
        disabled: !!m.disabledReason })),
      ...(onProfile ? (profiles?.map(p => ({ id: "profile/" + p.id, label: p.id,
        description: p.disabledReason ?? setup ?? p.description,
        disabled: !!p.disabledReason || !!setup,
        selected: mode === "custom" && (choice?.kind === "profile" && choice.id === p.id || report?.profile === p.id),
      })) ?? [{ id: "profiles", label: "Named permission profiles", disabled: true, description: "No permission profiles reported." }]) : []),
      ...onCustom ? [{ id: "custom-edit", label: "Custom permissions…", separatorBefore: true,
        selected: mode === "custom" && !report?.profile && choice?.kind !== "profile" }] : [],
      ...(onSetup ? [{ id: "setup" as const, label: "Set up in CLI", separatorBefore: true }] : [])]}
    onSelect={id => {
      close();
      if (id === "setup") onSetup?.();
      else if (id === "custom-edit") onCustom?.();
      else if (id.startsWith("profile/")) onProfile?.(id.slice(8));
      else if (id !== "report" && id !== "profiles") onChange(id as SessionSettings["mode"]);
    }} />;
}
