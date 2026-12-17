import { useAction } from "../ui/use-action.ts";
import { binding, ShortcutBinding, shortcutConflict, shortcutIds, shortcuts, type NotificationSound, type ShortcutId, type ShortcutOverrides, type SettingsPatch } from "@terret/protocol";
import { useState } from "react";
import { playSound } from "../state/notification-sound.ts";
import { keyBinding } from "../state/shortcuts.ts";
import { Button, FormRow } from "../ui/primitives.tsx";

export function SoundField({ value, onChange }: { value: NotificationSound; onChange(value: NotificationSound): void }) {
  const [error, setError] = useState(false);
  return <FormRow label="Notification sound" help={error ? "The sound could not be played." : undefined}>
    <div className="sound-controls">
      <select aria-label="Notification sound" value={value} onChange={e => { setError(false); onChange(e.target.value as NotificationSound); }}>
        <option value="system">System</option><option value="off">Off</option><option value="bell">Soft bell</option><option value="drop">Droplet</option>
      </select>
      <Button variant="gray" disabled={value === "off"} onClick={() => {
        setError(false);
        if (value === "system") window.terret.testNotificationSound();
        else void playSound(value).catch(() => setError(true));
      }}>Test</Button>
    </div>
  </FormRow>;
}

const keyLabels: Record<string, string> = { ArrowUp: "↑", ArrowDown: "↓", ArrowLeft: "←", ArrowRight: "→", Escape: "Esc" };

export function ShortcutEditor({ overrides, save }: { overrides: ShortcutOverrides; save(patch: SettingsPatch): Promise<boolean> }) {
  const [editing, setEditing] = useState<ShortcutId | null>(null);
  const [notice, setNotice] = useState<{ id: ShortcutId; text: string }>();
  const { pending: busy, act: perform } = useAction();
  async function change(id: ShortcutId | null, key: string | null) {
    if (id) {
      const other = shortcutConflict(id, key ?? shortcuts[id][1], overrides);
      if (other) { setNotice({ id, text: "Already used by " + shortcuts[other][0] + "." }); return; }
    }
    await perform(async () => {
      if (await save({ shortcuts: id ? { [id]: key } : null })) { setEditing(null); setNotice(undefined); }
    });
  }
  return <div className="form-group">
      {shortcutIds.map(id => <FormRow key={id} label={shortcuts[id][0]} help={notice?.id === id ? notice.text : editing === id ? "Press a shortcut, or Tab to cancel." : undefined}>
        <div>
          <Button variant="gray" data-own-escape={editing === id ? "" : undefined}
            aria-label={`Change ${shortcuts[id][0]} shortcut, ${binding(id, overrides)}`} disabled={busy}
            onClick={() => { setEditing(id); setNotice(undefined); }}
            onBlur={() => { setEditing(null); setNotice(undefined); }}
            onKeyDown={e => {
              if (editing !== id || e.key === "Tab") return;
              e.preventDefault();
              e.stopPropagation();
              if (e.repeat || ["Control", "Meta", "Alt", "Shift"].includes(e.key)) return;
              const key = keyBinding(e);
              const result = ShortcutBinding.safeParse(key);
              if (!result.success) { setNotice({ id, text: result.error.issues[0]!.message }); return; }
              void change(id, key);
            }}>{editing === id ? "Listening…" : binding(id, overrides).split("+").map(k => keyLabels[k] ?? k).join("+")}</Button>
          <Button variant="plain" disabled={busy || !overrides[id]} aria-label={`Reset ${shortcuts[id][0]} shortcut`} onClick={() => void change(id, null)}>Reset</Button>
        </div>
      </FormRow>)}
      <Button variant="plain" disabled={busy || !Object.keys(overrides).length} onClick={() => void change(null, null)}>Reset all shortcuts</Button>
  </div>;
}
