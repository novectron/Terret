import { CustomPalette, DEFAULT_ACCENT, PALETTES, type Settings, type SettingsPatch } from "@terret/protocol";
import { useState } from "react";
import { paletteProblems, readPalette } from "../ui/palette-colors.ts";
import { Button, DestructiveSheet, Sheet, SheetActions } from "../ui/primitives.tsx";
import { useAction } from "../ui/use-action.ts";
import { PaletteEditor } from "./PaletteEditor.tsx";

type Appearance = NonNullable<SettingsPatch["appearance"]>;

const newId = () => "custom-" + crypto.randomUUID();

/** Create, edit, share and delete custom themes. Built-in ones can only be copied. */
export function CustomPalettes({ value, save, onPreview }: {
  value: Settings["appearance"]; save(appearance: Appearance): Promise<boolean>; onPreview(appearance?: Appearance): void;
}) {
  const [editing, setEditing] = useState<{ id: string; palette: CustomPalette }>();
  const [sheet, setSheet] = useState<"import" | "delete">();
  const copy = useAction();
  const [copied, setCopied] = useState(false);
  const { palette: id, customPalettes } = value;
  const current = Object.hasOwn(customPalettes, id) ? customPalettes[id] : undefined;
  const store = async (id: string, palette: CustomPalette) => {
    // A custom accent would hide the theme's own.
    if (!await save({ palette: id, accent: DEFAULT_ACCENT, customPalettes: { [id]: palette } })) throw new Error("Couldn’t save the theme. Try again.");
  };

  return <div className="palette-actions">
    <Button variant="gray" onClick={() => {
      const name = current?.name ?? PALETTES.find(p => p.id === id)?.label ?? "theme";
      setEditing({ id: newId(), palette: { name: ("My " + name).slice(0, 40), ...readPalette(id) } });
    }}>New theme…</Button>
    <Button variant="gray" onClick={() => setSheet("import")}>Import…</Button>
    {current && <>
      <Button variant="gray" onClick={() => setEditing({ id, palette: current })}>Edit…</Button>
      <Button variant="gray" onClick={() => void copy.act(async () => {
        await navigator.clipboard.writeText(JSON.stringify(current, null, 2));
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
      })}>{copied ? "Copied" : "Copy as JSON"}</Button>
      <Button variant="gray" onClick={() => setSheet("delete")}>Delete…</Button>
    </>}
    {copy.error && <p role="alert" className="sheet-error">{copy.error}</p>}
    {editing && <PaletteEditor key={editing.id} {...editing} onPreview={onPreview}
      save={palette => store(editing.id, palette)} close={() => setEditing(undefined)} />}
    {sheet === "import" && <ImportPalette save={palette => store(newId(), palette)} close={() => setSheet(undefined)} />}
    {sheet === "delete" && current && <DestructiveSheet title={`Delete ${current.name}?`} action="Delete"
      onClose={() => setSheet(undefined)} onConfirm={() => void save({ palette: "quartz", customPalettes: { [id]: null } })}>
      <p className="sheet-text">Terret switches to Quartz. You can’t undo this.</p>
    </DestructiveSheet>}
  </div>;
}

function parsePalette(text: string): CustomPalette {
  let json: unknown;
  try { json = JSON.parse(text); }
  catch { throw new Error("This isn’t valid JSON. Paste the whole copied theme."); }
  const parsed = CustomPalette.safeParse(json);
  if (!parsed.success) {
    const { path, message } = parsed.error.issues[0]!;
    throw new Error(`This isn’t a Terret theme. ${path.length ? path.join(" → ") + ": " : ""}${message}`);
  }
  const [problem] = paletteProblems(parsed.data);
  if (problem) throw new Error("This theme is hard to read. " + problem);
  return parsed.data;
}

function ImportPalette({ save, close }: { save(palette: CustomPalette): Promise<void>; close(): void }) {
  const [text, setText] = useState("");
  const { pending, error, act } = useAction();
  return <Sheet title="Import a theme" confirm busy={pending} onClose={close}>
    <textarea className="palette-json mono" aria-label="Theme JSON" rows={12} spellCheck={false} value={text}
      placeholder="Paste a theme copied from Terret" onChange={e => setText(e.target.value)} />
    {error && <p role="alert" className="sheet-error">{error}</p>}
    <SheetActions><Button variant="filled" disabled={pending || !text.trim()}
      onClick={() => void act(async () => { await save(parsePalette(text)); close(); })}>Import</Button></SheetActions>
  </Sheet>;
}
