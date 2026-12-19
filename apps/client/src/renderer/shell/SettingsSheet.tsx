import { McpManager } from "./McpManager.tsx";
import { useAction } from "../ui/use-action.ts";
import { errorText } from "../../shared/error-text.ts";
import { useShallow } from "zustand/react/shallow";
import { flushDrafts } from "../state/draft-sync.ts";
import { newAcpAgentId, type Settings, type SettingsPatch } from "@terret/protocol";
import { Bell, Bot, Cable, Keyboard, RefreshCw, Server, Settings2, SlidersHorizontal } from "lucide-react";
import { useRef, useState } from "react";
import { useConnection } from "../state/connection.ts";
import { useWorkspace } from "../state/workspace.ts";
import { useUi } from "../state/ui.ts";
import { moveControlFocus } from "../ui/control-focus.ts";
import { Button, FormRow, Sheet, SheetActions } from "../ui/primitives.tsx";
import { CustomPalettes } from "./CustomPalettes.tsx";
import { SessionDefaults } from "./SessionDefaults.tsx";
import { NativeSettings } from "./NativeSettings.tsx";
import { ShortcutEditor, SoundField } from "./DesktopPreferences.tsx";
import { AgentSettings } from "./AgentSettings.tsx";
import { UpdateSettings } from "./UpdateSettings.tsx";
import { AcpAgentEditor } from "./AcpAgentEditor.tsx";
import { RestoreBackup } from "./StartupFailure.tsx";
import { EditorSettings } from "./EditorSettings.tsx";
import { Diagnostics } from "./Diagnostics.tsx";
import { ConnectionBanner } from "./ConnectionBanner.tsx";
import { AppearanceFields, AutoTitleField, ContinueAfterRestartField, IntegrationOptions, IntegrationsField, NameField, SettingInput, NotificationField, ServerPolicyField, SyncConversationsField } from "./SettingsFields.tsx";

const tabs = [["General", Settings2], ["Harnesses", Bot], ["MCP servers", Cable], ["Defaults", SlidersHorizontal], ["Notifications", Bell], ["Shortcuts", Keyboard], ["Updates", RefreshCw], ["Server", Server]] as const;
type Tab = typeof tabs[number][0];

export function SettingsSheet({ settings, onSetup, onPreviewAppearance }: {
  settings: Settings; onSetup(): void; onPreviewAppearance(appearance: SettingsPatch["appearance"]): void;
}) {
  const { client, updateSettings } = useConnection(useShallow(s => ({ client: s.client, updateSettings: s.updateSettings })));
  const [tab, setTab] = useState<Tab>(() => useUi.getState().settingsTab ?? "General");
  const [native, setNative] = useState<string>();
  const [acp, setAcp] = useState<string>();
  const [error, setError] = useState<string>();
  const [confirmShutdown, setConfirmShutdown] = useState(false);
  const { pending: shuttingDown, act } = useAction();
  const layout = useRef<HTMLDivElement>(null);
  const pending = useRef(new Set<Promise<boolean>>());

  function save(patch: SettingsPatch) {
    setError(undefined);
    const write = updateSettings(patch).then(() => true, err => { setError(errorText(err)); return false; });
    pending.current.add(write);
    void write.then(() => pending.current.delete(write));
    return write;
  }

  async function saved() {
    const field = document.activeElement;
    if (field instanceof HTMLInputElement && field.hasAttribute("data-setting")) field.blur();
    await Promise.all(pending.current);
    const invalid = layout.current?.querySelector<HTMLInputElement>("[data-setting]:invalid");
    return !invalid || invalid.reportValidity();
  }
  const close = async () => {
    if (await saved()) useUi.getState().setSettingsOpen(false);
  };

  function onTerminal() {
    const { selectedTeamId, screen } = useWorkspace.getState();
    if (selectedTeamId || screen) useWorkspace.getState().select(null);
    void close();
  }

  if (native) return <NativeSettings harness={native} close={() => setNative(undefined)} />;
  return <Sheet title="Settings" onClose={() => void close()} status={<ConnectionBanner />}>
    <div className="settings-layout" ref={layout}>
      <div className="settings-nav" role="tablist" aria-label="Settings" aria-orientation="vertical"
        onKeyDown={e => moveControlFocus(e, '[role="tab"]', "vertical", true)}>
        {tabs.map(([label, Icon]) => <button key={label} type="button" role="tab" id={"tab-" + label}
          aria-selected={tab === label} tabIndex={tab === label ? 0 : -1} aria-controls="settings-pane"
          onClick={async event => {
            const button = event.currentTarget;
            if (label === tab) return;
            if (!await saved()) return;
            setTab(label);
            requestAnimationFrame(() => button.focus());
          }}><Icon size={16} aria-hidden />{label}</button>)}
      </div>
      <div className="settings-pane" key={tab} role="tabpanel" id="settings-pane" aria-labelledby={"tab-" + tab} tabIndex={0}>
        {tab === "General" && <>
          <h3 className="form-group-title">Profile</h3>
          <div className="form-group">
            <NameField value={settings.profile.name} save={name => save({ profile: { name } })} />
          </div>

          <EditorSettings value={settings.editor} onPath={executable => save({ editor: { executable } })}
            onOptions={editor => void save({ editor })}
            onPrefer={preferred => void save({ editor: { preferred, executable: "" } })} />

          <h3 className="form-group-title">Appearance</h3>
          <div className="form-group">
            <AppearanceFields value={settings.appearance} onChange={(appearance) => void save({ appearance })}
              themeActions={<CustomPalettes value={settings.appearance} save={appearance => save({ appearance })} onPreview={onPreviewAppearance} />} />
          </div>

          <h3 className="form-group-title">History</h3>
          <div className="form-group">
            <SyncConversationsField value={settings.integrations.syncConversations} onChange={syncConversations => void save({ integrations: { syncConversations } })} />
          </div>

          <h3 className="form-group-title">Setup</h3>
          <div className="form-group"><FormRow label="Welcome to Terret"><Button variant="gray" onClick={async () => {
            if (await saved()) { useUi.getState().setSettingsOpen(false); onSetup(); }
          }}>Run setup again</Button></FormRow></div>
        </>}
        {tab === "MCP servers" && <>
          <McpManager editAgent={async id => { if (await saved()) setAcp(id); }} />
          {acp && <AcpAgentEditor id={acp} agent={settings.acpAgents[acp]} close={() => setAcp(undefined)} />}
        </>}
        {tab === "Harnesses" && <>
          <AgentSettings agents={settings.agents} beforeOpen={saved}
            acpAgents={settings.acpAgents} editAcp={async id => { if (await saved()) setAcp(id ?? newAcpAgentId()); }}
            onEdit={(id, change) => save({ agents: { [id]: change } })}
            onNative={async h => { if (await saved()) setNative(h.id); }}
            onTerminal={onTerminal} />
          {acp && <AcpAgentEditor id={acp} agent={settings.acpAgents[acp]} close={() => setAcp(undefined)} />}
          <h3 className="form-group-title">Shared across harnesses</h3>
          <div className="form-group">
            <IntegrationsField value={settings.integrations.enabled} onChange={(enabled) => void save({ integrations: { enabled } })} />
            <IntegrationOptions value={settings.integrations} onChange={integrations => void save({ integrations })} />
            <AutoTitleField value={settings.conversations.autoTitle} onChange={autoTitle => void save({ conversations: { autoTitle } })} />
            <ContinueAfterRestartField value={settings.server.continueAfterRestart} onChange={continueAfterRestart => void save({ server: { continueAfterRestart } })} />
          </div>

        </>}
        {tab === "Defaults" && <><h3 className="form-group-title">Session defaults</h3><SessionDefaults saveSettings={save} /></>}
        {tab === "Notifications" && <>
          <h3 className="form-group-title">Notifications</h3>
          <div className="form-group">
            <SoundField value={settings.notifications.sound} onChange={sound => void save({ notifications: { sound } })} />
            <NotificationField value={settings.notifications.enabled} onChange={(enabled) => void save({ notifications: { enabled } })} />
          </div>
        </>}
        {tab === "Shortcuts" && <ShortcutEditor overrides={settings.shortcuts} save={save} />}
        {tab === "Updates" && <UpdateSettings policies={settings.updates} save={save} onTerminal={onTerminal} beforeInstall={async () => {
          if (!await saved()) return false;
          await flushDrafts();
          return true;
        }} />}
        {tab === "Server" && <>
          <h3 className="form-group-title">Server</h3>
          <div className="form-group">
            <ServerPolicyField value={settings.server.onLastClientDisconnect} onChange={(onLastClientDisconnect) => void save({ server: { onLastClientDisconnect } })} />
            <FormRow label="Stop server" help="Ends running work and closes Terret.">
              <Button variant="gray" disabled={!client} onClick={() => setConfirmShutdown(true)}>Stop server…</Button>
            </FormRow>
            {confirmShutdown && <Sheet title="Stop server?" confirm busy={shuttingDown} onClose={() => setConfirmShutdown(false)}>
              <p className="sheet-text">Stopping the server ends any running work and closes Terret.</p>
              <SheetActions>
                <Button variant="destructive" disabled={!client || shuttingDown} onClick={() => void act(async () => {
                  if (!await saved()) { setConfirmShutdown(false); return; }
                  await flushDrafts();
                  await client?.request("server.shutdown");
                  setConfirmShutdown(false);
                }, err => { setError(errorText(err)); setConfirmShutdown(false); })}>Stop server</Button>
              </SheetActions>
            </Sheet>}
            <FormRow label="Delete snapshots of archived sessions after">
              <label className="settings-retention">
                <SettingInput type="number" min={1} step={1} required max={Number.MAX_SAFE_INTEGER}
                  aria-label="Delete snapshots of archived sessions after (days)"
                  value={String(settings.checkpoints.retentionDays)}
                  save={value => save({ checkpoints: { retentionDays: Number(value) } })} />
                days
              </label>
            </FormRow>
            <FormRow label="Backups" stacked><RestoreBackup manage /></FormRow>
            <FormRow label="About" stacked><Diagnostics /></FormRow>
          </div>
        </>}
        {error && <p role="alert" className="sheet-text sheet-error">{error}</p>}
      </div>
    </div>
  </Sheet>;
}
