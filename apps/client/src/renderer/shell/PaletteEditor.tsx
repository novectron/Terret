import { DEFAULT_ACCENT, type CustomPalette, type SettingsPatch } from "@terret/protocol";
import { useEffect, useState } from "react";
import { COLOR_LABELS, COLOR_NAMES, paletteProblems, type ColorName, type Mode } from "../ui/palette-colors.ts";
import { Button, FormRow, SegmentedControl, Sheet, SheetActions } from "../ui/primitives.tsx";
import { useAction } from "../ui/use-action.ts";

const MODES = [{ value: "light", label: "Light" }, { value: "dark", label: "Dark" }] as const;

/** Edits one theme while the whole window previews it. */
export function PaletteEditor({ id, palette, onPreview, save, close }: {
  id: string; palette: CustomPalette; onPreview(appearance: SettingsPatch["appearance"]): void;
  save(palette: CustomPalette): Promise<void>; close(): void;
}) {
  const [draft, setDraft] = useState(palette);
  // The last draft that was readable. An unreadable one could hide the editor's own controls.
  const [shown, setShown] = useState(palette);
  const [mode, setMode] = useState<Mode>(() => document.documentElement.dataset.theme === "dark" ? "dark" : "light");
  const { pending, error, act } = useAction();
  const problems = paletteProblems(draft);

  useEffect(() => {
    onPreview({ palette: id, theme: mode, accent: DEFAULT_ACCENT, customPalettes: { [id]: shown } });
  }, [id, mode, shown, onPreview]);
  useEffect(() => () => onPreview(undefined), [onPreview]);

  const paint = (color: ColorName, hex: string) => {
    const next = { ...draft, [mode]: { ...draft[mode], [color]: hex } };
    setDraft(next);
    if (!paletteProblems(next).length) setShown(next);
  };
  return <Sheet title="Edit theme" confirm busy={pending} onClose={close}>
    <div className="form-group">
      <FormRow label="Name"><input className="settings-name" maxLength={40} value={draft.name}
        onChange={e => setDraft({ ...draft, name: e.target.value })} /></FormRow>
      <FormRow stacked label="Colors for">
        <SegmentedControl label="Colors for" value={mode} options={MODES} onChange={setMode} />
      </FormRow>
      <div className="palette-colors">
        {COLOR_NAMES.map(color => <label key={color} className="palette-color">
          <input type="color" value={draft[mode][color]} onChange={e => paint(color, e.target.value)} />
          {COLOR_LABELS[color]}
        </label>)}
      </div>
    </div>
    <div role="status" className="palette-problems">
      {problems.length ? <>
        <p>Fix these to save. The window keeps showing the last readable version.</p>
        <ul>{problems.map(problem => <li key={problem}>{problem}</li>)}</ul>
      </> : <p>All text is easy to read in light and dark.</p>}
    </div>
    {error && <p role="alert" className="sheet-error">{error}</p>}
    <SheetActions><Button variant="filled" disabled={pending || !draft.name.trim() || problems.length > 0}
      onClick={() => void act(async () => { await save({ ...draft, name: draft.name.trim() }); close(); })}>Save</Button></SheetActions>
  </Sheet>;
}
