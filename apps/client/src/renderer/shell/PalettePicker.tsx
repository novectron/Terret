import { PALETTES, type PaletteId, type Settings } from "@terret/protocol";
import { moveControlFocus } from "../ui/control-focus.ts";
import "./palette-picker.css";

/** Each card draws a small window in the palette's own colors, half light and half dark. */
export function PalettePicker({ value, custom, onChange }: {
  value: PaletteId; custom: Settings["appearance"]["customPalettes"]; onChange: (palette: PaletteId) => void;
}) {
  const palettes = [...PALETTES, ...Object.entries(custom).map(([id, { name }]) => ({ id, label: name }))];
  return <div className="palettes" role="radiogroup" aria-label="Theme"
    onKeyDown={e => moveControlFocus(e, '[role="radio"]', "both", true)}>
    {palettes.map(({ id, label }) => <button key={id} type="button" role="radio" className="palette"
      aria-checked={id === value} tabIndex={id === value ? 0 : -1} onClick={() => onChange(id)}>
      <span className="palette-preview" aria-hidden="true">
        {["light", "dark"].map(theme => <span key={theme} className="palette-half" data-palette={id} data-theme={theme}>
          <span className="palette-text" /><span className="palette-text" /><span className="palette-accent" />
        </span>)}
      </span>
      <span className="palette-name" title={label}>{label}</span>
    </button>)}
  </div>;
}
