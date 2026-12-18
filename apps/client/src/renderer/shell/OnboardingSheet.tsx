import { errorText } from "../../shared/error-text.ts";
import { applySettingsPatch, type Settings, type SettingsPatch } from "@terret/protocol";
import { useEffect, useRef, useState } from "react";
import { useWorkspace } from "../state/workspace.ts";
import { useConnection } from "../state/connection.ts";
import { Button } from "../ui/primitives.tsx";
import { TerminalPanel } from "../panels/TerminalPanel.tsx";
import { AgentSettings } from "./AgentSettings.tsx";
import { AppearanceFields, ChatAccessField, IntegrationsField, NameField, NotificationField, ServerPolicyField, SyncConversationsField } from "./SettingsFields.tsx";

const STEPS = ["Your name", "Appearance", "Harnesses", "Integrations", "Notifications and server"] as const;

export function OnboardingSheet({ settings, onPreviewAppearance, onFinish }: {
  settings: Settings;
  onFinish(): void;
  onPreviewAppearance: (appearance: SettingsPatch["appearance"]) => void;
}) {
  const updateSettings = useConnection((s) => s.updateSettings);
  const [index, setIndex] = useState(0);
  const [terminal, setTerminal] = useState(false);
  const [draft, setDraft] = useState<SettingsPatch>({});
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const content = useRef<HTMLDivElement>(null);
  const values = applySettingsPatch(settings, draft);
  const step = STEPS[index];

  useEffect(() => {
    content.current?.querySelector<HTMLElement>('input, button:not([role="radio"]), button[aria-checked="true"]')?.focus();
  }, [index]);

  useEffect(() => {
    onPreviewAppearance(draft.appearance);
    return () => onPreviewAppearance(undefined);
  }, [draft.appearance, onPreviewAppearance]);

  // Only save edited keys so skipping or another window's edits can't reset a preference.
  const go = async (to: number, skip = false) => {
    if (saving) return;
    const finished = to === STEPS.length;
    if (!finished) {
      setTerminal(false);
      setIndex(to);
      return;
    }
    const patch = { ...draft, onboarding: { completed: true } };
    setError(undefined);
    setSaving(true);
    try {
      if (!skip && !settings.onboarding.completed && !await useWorkspace.getState().chooseFolder()) useWorkspace.getState().newSession(null);
      await updateSettings(patch);
      onFinish();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <main className="first-run" aria-labelledby="setup-title">
      <div className="first-run-inner">
        <h1 id="setup-title">Welcome to Terret</h1>
        <div className="onboarding-content" inert={saving} ref={content} onKeyDown={e => {
          if (!terminal && e.key === "Enter" && !e.nativeEvent.isComposing && e.target instanceof HTMLInputElement && e.target.type === "text") {
            e.preventDefault();
            void go(index + 1);
          }
        }}>
          {step === "Harnesses" ? terminal ? <>
            <Button onClick={() => setTerminal(false)}>Back to harnesses</Button>
            <div className="onboarding-terminal"><TerminalPanel /></div>
          </> : <AgentSettings compact agents={settings.agents} onTerminal={() => setTerminal(true)} /> : (
            <>
              <h3 className="form-group-title">{step}</h3>
              <div className="form-group">
                {step === "Your name" && <NameField value={values.profile.name} onChange={(name) => setDraft(d => ({ ...d, profile: { name } }))} />}
                {step === "Appearance" && (
                  <AppearanceFields
                    value={values.appearance}
                    onChange={(change) => setDraft((d) => ({ ...d, appearance: { ...d.appearance, ...change } }))}
                  />
                )}
                {step === "Integrations" && (
                  <>
                    <IntegrationsField value={values.integrations.enabled}
                      onChange={enabled => setDraft(d => ({ ...d, integrations: { ...d.integrations, enabled } }))} />
                    {values.integrations.enabled && <ChatAccessField value={values.integrations.chatAccess}
                      onChange={chatAccess => setDraft(d => ({ ...d, integrations: { ...d.integrations, chatAccess } }))} />}
                    <SyncConversationsField value={values.integrations.syncConversations}
                      onChange={syncConversations => setDraft(d => ({ ...d, integrations: { ...d.integrations, syncConversations } }))} />
                  </>
                )}
                {step === "Notifications and server" && (
                  <>
                    <NotificationField
                      value={values.notifications.enabled}
                      onChange={(enabled) => setDraft((d) => ({ ...d, notifications: { enabled } }))}
                    />
                    <ServerPolicyField
                      value={values.server.onLastClientDisconnect}
                      onChange={(onLastClientDisconnect) => setDraft((d) => ({ ...d, server: { onLastClientDisconnect } }))}
                    />
                  </>
                )}
              </div>
            </>
          )}
        </div>
        {error && <p role="alert" className="sheet-text sheet-error">{error}</p>}
        <div className="sheet-actions onboarding-actions">
          <span className="onboarding-progress" role="status">Step {index + 1} of {STEPS.length}</span>
          <Button variant="gray" disabled={saving || index === 0} onClick={() => void go(index - 1)}>Back</Button>
          <Button disabled={saving} onClick={() => void go(STEPS.length, true)}>Skip setup</Button>
          <Button variant="filled" disabled={saving} onClick={() => void go(index + 1)}>
            {index === STEPS.length - 1 && !settings.onboarding.completed ? "Choose folder…" : "Continue"}
          </Button>
        </div>
      </div>
    </main>
  );
}
