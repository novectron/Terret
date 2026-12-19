import { useWorkspace } from "../state/workspace.ts";
import { chatScopes, type Density, type Font, type LastClientPolicy, type Settings, type ThemePreference } from "@terret/protocol";
import { useEffect, useState, type ComponentProps, type ReactNode } from "react";
import { useConnection } from "../state/connection.ts";
import { queuedRefresh } from "../state/queued-refresh.ts";
import { FormRow, SegmentedControl, Switch } from "../ui/primitives.tsx";
import { AccentPicker } from "./AccentPicker.tsx";
import { PalettePicker } from "./PalettePicker.tsx";

const THEMES = [
  { value: "system", label: "System" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
] as const satisfies readonly { value: ThemePreference; label: string }[];

const DENSITIES = [
  { value: "compact", label: "Compact" },
  { value: "regular", label: "Regular" },
  { value: "spacious", label: "Spacious" },
] as const satisfies readonly { value: Density; label: string }[];

const FONTS = [
  { value: "noto-sans", label: "Noto Sans" },
  { value: "system", label: "System" },
] as const satisfies readonly { value: Font; label: string }[];

const POLICIES: { value: LastClientPolicy; label: string; help: string }[] = [
  { value: "keep-running", label: "Keep running", help: "Agents keep working after you close the window." },
  { value: "stop-when-idle", label: "Stop when idle", help: "Let running agents finish, then shut down." },
  { value: "stop", label: "Stop", help: "Shut down when the last window closes." },
];

type Field<T, Change = T> = { value: T; onChange: (change: Change) => void };

/** Text edits stay in their input until blur, including Escape or a sheet action. */
export function SettingInput({ value, save, ...props }: Omit<ComponentProps<"input">, "value"> & {
  value: string; save(value: string): Promise<boolean>;
}) {
  const [edit, setEdit] = useState<string>();
  return <input {...props} data-setting value={edit ?? value}
    onChange={e => { e.currentTarget.setCustomValidity(""); setEdit(e.currentTarget.value); }}
    onKeyDown={e => { if (e.key === "Enter") e.currentTarget.blur(); }}
    onBlur={async e => {
      const input = e.currentTarget;
      const next = input.value;
      if (!input.validity.valid) return;
      if (next === value || await save(next)) setEdit(current => current === next ? undefined : current);
      else if (next === input.value) input.setCustomValidity("Check this setting and try again.");
    }} />;
}

export function NameField({ value, onChange, save }: { value: string } & (
  { onChange(name: string): void; save?: never } | { save(name: string): Promise<boolean>; onChange?: never }
)) {
  const props = { className: "settings-name", "aria-label": "Display name", autoComplete: "name", value };
  return <FormRow label="Display name" help="Agents use this name to address you in team conversations.">
    {save ? <SettingInput {...props} save={save} /> : <input {...props} onChange={e => onChange(e.target.value)} />}
  </FormRow>;
}

export function AppearanceFields({ value, onChange, themeActions }:
  Field<Settings["appearance"], Partial<Settings["appearance"]>> & { themeActions?: ReactNode }) {
  return (
    <>
      <FormRow stacked label="Theme">
        <PalettePicker value={value.palette} custom={value.customPalettes} onChange={(palette) => onChange({ palette })} />
        {themeActions}
      </FormRow>
      <FormRow stacked label="Light or dark">
        <SegmentedControl label="Light or dark" value={value.theme} options={THEMES} onChange={(theme) => onChange({ theme })} />
      </FormRow>
      <FormRow stacked label="Density">
        <SegmentedControl label="Density" value={value.density} options={DENSITIES} onChange={(density) => onChange({ density })} />
      </FormRow>
      <FormRow stacked label="Interface font">
        <SegmentedControl label="Interface font" value={value.font} options={FONTS} onChange={(font) => onChange({ font })} />
      </FormRow>
      <FormRow stacked label="Reply font" help="For what agents write in chats.">
        <SegmentedControl label="Reply font" value={value.replyFont} options={FONTS} onChange={(replyFont) => onChange({ replyFont })} />
      </FormRow>
      <FormRow label="Harness colors" help="Use harness colors in chats and on working indicators in the sidebar.">
        <Switch aria-label="Harness colors"
          checked={value.dynamic} onChange={e => onChange({ dynamic: e.target.checked })} />
      </FormRow>
      <FormRow label="Accent color">
        <AccentPicker value={value.accent} onChange={(accent) => onChange({ accent })} />
      </FormRow>
    </>
  );
}

export function IntegrationsField({ value, onChange }: Field<boolean>) {
  return (
    <FormRow
      label="Terret integrations"
      help="Adds Terret instructions and tools when a chat starts or resumes."
    >
      <Switch aria-label="Terret integrations"
        checked={value}
        onChange={(e) => onChange(e.target.checked)}
      />
    </FormRow>
  );
}

export function ChatAccessField({ value, onChange }: Field<Settings["integrations"]["chatAccess"]>) {
  const help = {
    off: "Agents can’t look up other chats.",
    referenced: "Agents can read chats you mention with @, including future replies.",
    project: "Agents can search chats in this project, including other worktrees. Folderless chats need a mention.",
    all: "Agents can search every solo chat, including archived chats and chats in other projects.",
  };
  return <FormRow label="Cross-chat access" help={help[value]}>
    <select className="settings-name" aria-label="Cross-chat access" value={value}
      onChange={e => onChange(e.target.value as typeof value)}>
      {Object.entries(chatScopes).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
    </select>
  </FormRow>;
}

export function IntegrationOptions({ value, onChange }: Field<Settings["integrations"], Partial<Settings["integrations"]>>) {
  if (!value.enabled) return null;
  return <>
    <FormRow label="Shared project memory" help="Agents across providers can read this project’s notes. Automatic lets them edit or delete notes without approval.">
      <select className="settings-name memory-choice" aria-label="Shared project memory" value={value.projectMemory}
        onChange={event => onChange({ projectMemory: event.target.value as typeof value.projectMemory })}>
        <option value="off">Off</option>
        <option value="propose">Propose changes</option>
        <option value="automatic">Automatic</option>
      </select>
    </FormRow>
    <ChatAccessField value={value.chatAccess} onChange={chatAccess => onChange({ chatAccess })} />
    {([["agentTeams", "Agent teams"], ["delegation", "Delegation"]] as const).map(([key, label]) =>
      <FormRow key={key} label={label} help={key === "delegation"
        ? "Tools and instructions are set when a chat opens or resumes. Turning this off blocks calls in open chats immediately. If a chat opened while off, reopen it to get the tools."
        : undefined}>
        <Switch aria-label={label}
          checked={value[key]} onChange={e => onChange({ [key]: e.target.checked })} />
      </FormRow>)}
    {value.delegation && <>
      <DelegationLimit label="Running children per chat" value={value.delegationChildren} onChange={delegationChildren => onChange({ delegationChildren })} />
      <DelegationLimit label="Delegation depth" help="A depth of 1 allows direct children. Leave blank for unlimited delegation."
        value={value.delegationDepth} onChange={delegationDepth => onChange({ delegationDepth })} />
    </>}
  </>;
}

function DelegationLimit({ label, help = "Leave blank for no limit.", value, onChange }: Field<number | null> & { label: string; help?: string }) {
  return <FormRow label={label} help={help}>
    <input key={value} type="number" min={1} step={1} className="settings-name" aria-label={label} placeholder="Unlimited"
      defaultValue={value ?? ""} onBlur={({ currentTarget: input }) => {
        if (!input.validity.valid) input.value = value?.toString() ?? "";
        else if ((input.value ? input.valueAsNumber : null) !== value) onChange(input.value ? input.valueAsNumber : null);
      }} />
  </FormRow>;
}

export function SyncConversationsField({ value, onChange }: Field<boolean>) {
  const client = useConnection(s => s.client);
  const [unavailable, setUnavailable] = useState<string[]>([]);
  useEffect(() => {
    setUnavailable([]);
    if (!client || !value) return;
    const queue = queuedRefresh(async () => {
      const result = await client.request("nativeSessions.syncStatus");
      if (queue.active) setUnavailable(result.unavailable);
    }, () => {});
    const offs = [client.on("nativeSessions.syncStatusChanged", queue.refresh)];
    if (client.state === "open") void queue.refresh();
    return () => { queue.dispose(); offs.forEach(off => off()); };
  }, [client, value]);

  const label = "Sync conversations from your CLIs";
  return <>
    <FormRow label={label} help="Show CLI conversations from your folders. Messages load when you open a conversation.">
      <Switch aria-label={label}
        checked={value} onChange={e => onChange(e.target.checked)} />
    </FormRow>
    {value && unavailable.length > 0 && <div className="form-row">
      <span role="status" className="form-help">History sync couldn’t read all conversations from {unavailable.join(" and ")}.</span>
    </div>}
  </>;
}

export function NotificationField({ value, onChange }: Field<boolean>) {
  return (
    <FormRow label="Notify me" help="When a session you're not looking at finishes or needs you.">
      <Switch aria-label="Notify me"
        checked={value} onChange={e => onChange(e.target.checked)} />
    </FormRow>
  );
}

export function AutoTitleField({ value, onChange }: Field<boolean>) {
  const label = "Name conversations automatically";
  // Every ACP agent shares one adapter and so the same help.
  const help = useWorkspace(s => s.harnesses).flatMap(h => h.capabilities.presentation?.autoTitleHelp ?? []);
  return (
    <FormRow label={label} help={["Each CLI titles a new conversation from its first prompt.", ...new Set(help)].join(" ")}>
      <Switch aria-label={label}
        checked={value} onChange={e => onChange(e.target.checked)} />
    </FormRow>
  );
}

export function ContinueAfterRestartField({ value, onChange }: Field<boolean>) {
  const label = "Continue interrupted sessions after a restart";
  return (
    <FormRow label={label} help="Resume an interrupted solo turn once, then send any queued messages in order.">
      <Switch aria-label={label}
        checked={value} onChange={e => onChange(e.target.checked)} />
    </FormRow>
  );
}

export function ServerPolicyField({ value, onChange }: Field<LastClientPolicy>) {
  return (
    <FormRow stacked label="When the last window closes" help={POLICIES.find((p) => p.value === value)?.help}>
      <SegmentedControl label="When the last window closes" value={value} options={POLICIES} onChange={onChange} />
    </FormRow>
  );
}
