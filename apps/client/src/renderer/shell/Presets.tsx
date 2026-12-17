import { useAction } from "../ui/use-action.ts";
import { useRequest } from "../state/use-request.ts";
import { useState } from "react";
import { PRESET_LIMITS, PRESET_SLOTS, type Preset, type NativeContext, type PresetInventory } from "@terret/protocol";
import { useConnection } from "../state/connection.ts";
import { Button, DestructiveSheet, FormRow } from "../ui/primitives.tsx";

export function Presets({ harness, sessionId, projectId, onPreset }: NativeContext & { onPreset?(text: string): void }) {
  const client = useConnection(s => s.client);
  const [list, setList] = useState<PresetInventory>();
  const [draft, setDraft] = useState<Preset & { version: string }>();
  const [confirmRemove, setConfirmRemove] = useState<Preset & { version: string }>();
  const [revision, refresh] = useState(0);
  const { pending: busy, error, setError, act: perform } = useAction();
  useRequest([client, harness, sessionId, projectId, revision], () => client ? client.request("presets.list", { harness, projectId, sessionId }) : undefined,
    setList, setError);
  async function save(slot: number, preset: Omit<Preset, "slot"> | null, version: string) {
    if (!client || !list || busy) return;
    await perform(async () => {
      await client.request("presets.change", { harness, projectId, sessionId, change: { slot, preset, version } });
      setDraft(undefined);
    });
    refresh(value => value + 1);
  }
  const freeSlot = PRESET_SLOTS.find(slot => !list?.presets.some(preset => preset.slot === slot));
  const stale = !!list && (draft ?? confirmRemove)?.version !== undefined && (draft ?? confirmRemove)?.version !== list.version;
  return <>
    {error && <p role="alert" className="sheet-error">{error}</p>}
    {stale && <p className="sheet-note">The presets changed. Return to the list to review the current value.</p>}
    {!list && !error && <p className="sheet-note">Loading presets…</p>}
    {confirmRemove && <DestructiveSheet title={"Delete preset " + confirmRemove.slot + "?"} action="Delete"
      disabled={busy || stale} onClose={() => setConfirmRemove(undefined)}
      onConfirm={() => save(confirmRemove.slot, null, confirmRemove.version)}>
      <p className="sheet-text">{confirmRemove.label ?? confirmRemove.input.split("\n")[0]}</p>
    </DestructiveSheet>}
    {draft ? <form onSubmit={e => { e.preventDefault(); if (!stale) void save(draft.slot, { label: draft.label || undefined, input: draft.input }, draft.version); }}>
      <FormRow label="Slot"><select aria-label="Slot" value={draft.slot} disabled={busy} onChange={e => setDraft({ ...draft, slot: Number(e.target.value) })}>
        {PRESET_SLOTS.filter(slot => slot === draft.slot || !list?.presets.some(preset => preset.slot === slot)).map(slot => <option key={slot}>{slot}</option>)}
      </select></FormRow>
      <FormRow label="Name"><input className="shell-field request-input" aria-label="Name" value={draft.label ?? ""} maxLength={PRESET_LIMITS.label}
        onChange={e => setDraft({ ...draft, label: e.target.value })} /></FormRow>
      <FormRow label="Prompt or command" stacked><textarea className="shell-field request-input" aria-label="Prompt or command" autoFocus
        value={draft.input} maxLength={PRESET_LIMITS.input} rows={6} onChange={e => setDraft({ ...draft, input: e.target.value })} /></FormRow>
      <div className="sheet-actions"><Button disabled={busy} onClick={() => setDraft(undefined)}>Cancel</Button>
        <Button variant="filled" type="submit" disabled={busy || stale || !draft.input.trim()}>Save preset</Button></div>
    </form> : list && <>
      {list.presets.map(preset => <FormRow key={preset.slot} label={preset.slot + " · " + (preset.label ?? preset.input.split("\n")[0])}
        help={preset.label ? preset.input : undefined}>
        {onPreset && <Button onClick={() => onPreset(preset.input)}>Use in composer</Button>}
        <Button onClick={() => { setError(""); setDraft({ ...preset, version: list.version }); }}>Edit</Button>
        <Button disabled={busy} onClick={() => { setError(""); setConfirmRemove({ ...preset, version: list.version }); }}>Delete…</Button>
      </FormRow>)}
      {!list.presets.length && <p className="sheet-note">No presets saved.</p>}
      {freeSlot !== undefined && <Button variant="filled" onClick={() => setDraft({
        slot: freeSlot, input: "", version: list.version,
      })}>New preset</Button>}
    </>}
  </>;
}
