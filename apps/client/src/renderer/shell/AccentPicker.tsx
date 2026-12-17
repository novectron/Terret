import { contrastOn } from "../ui/palette-colors.ts";
import { ACCENT_PRESETS, DEFAULT_ACCENT } from "@terret/protocol";
import { Check } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Popover } from "../ui/Popover.tsx";
import { moveControlFocus } from "../ui/control-focus.ts";

const HEX = /^#?[0-9a-fA-F]{6}$/;
const normalize = (s: string) => `#${s.replace("#", "").toLowerCase()}`;

/**
 * Preset swatches plus a rainbow swatch for custom colors.
 * The rainbow opens a popover with a color preview and a hex field.
 */
export function AccentPicker({ value, onChange }: { value: string; onChange: (hex: string) => void }) {
  const current = value.toLowerCase();
  const isCustom = !ACCENT_PRESETS.some((p) => p.hex === current);

  return (
    <div className="accent-picker">
      <div className="accent-swatches" role="radiogroup" aria-label="Accent color"
        onKeyDown={e => moveControlFocus(e, '[role="radio"]', "both", true)}>
        {ACCENT_PRESETS.map((p) => {
          const selected = p.hex === current;
          const own = p.hex === DEFAULT_ACCENT;
          const label = own ? "Theme color" : p.label;
          return (
            <button
              key={p.id}
              type="button"
              role="radio"
              aria-checked={selected}
              tabIndex={selected ? 0 : -1}
              aria-label={label}
              title={label}
              className="accent-swatch"
              style={own ? { background: "var(--theme-accent)", color: "var(--theme-accent-contrast)" } : { background: p.hex, color: contrastOn(p.hex) }}
              onClick={() => onChange(p.hex)}
            >
              {selected && <Check size={11} strokeWidth={3} />}
            </button>
          );
        })}
        <Popover side="bottom" align="end" width={288} trigger={({ open, toggle }) => (
          <button
            type="button"
            role="radio"
            aria-checked={isCustom}
            tabIndex={isCustom ? 0 : -1}
            aria-haspopup="dialog"
            aria-expanded={open}
            aria-label={isCustom ? `Custom color ${current}` : "Custom color"}
            title={isCustom ? `Custom (${current})` : "Custom color…"}
            className="accent-swatch accent-swatch-rainbow"
            onClick={toggle}
          >
            {isCustom && <span className="accent-swatch-rainbow-core" style={{ background: current }} />}
          </button>
        )}>
          {() => <CustomColorPopover value={current} onChange={onChange} />}
        </Popover>
      </div>
    </div>
  );
}

function CustomColorPopover({
  value,
  onChange,
}: {
  value: string;
  onChange: (hex: string) => void;
}) {
  const [draft, setDraft] = useState(value);
  const input = useRef<HTMLInputElement>(null);
  // PopupSurface shows the native popover in a layout effect.
  useEffect(() => { input.current?.focus({ preventScroll: true }); }, []);
  // Only user edits are committed, so a blur never writes a stale draft back.
  const dirty = useRef(false);
  useEffect(() => {
    setDraft(value);
    dirty.current = false;
  }, [value]);

  const commit = () => {
    if (!dirty.current) return;
    dirty.current = false;
    if (!HEX.test(draft)) return setDraft(value);
    const hex = normalize(draft);
    if (hex !== value) onChange(hex);
  };
  const preview = HEX.test(draft) ? normalize(draft) : value;

  return (
    <div className="accent-popover" role="dialog" aria-label="Custom color">
      <div className="accent-popover-well" inert style={{ background: preview }} />
      <div className="accent-popover-side">
        <label className="accent-hex focus-field">
          <span className="accent-hex-prefix">Hex</span>
          <input
            className="accent-hex-input mono"
            value={draft}
            spellCheck={false}
            maxLength={7}
            aria-label="Hex color"
            ref={input}
            onChange={(e) => {
              setDraft(e.target.value);
              dirty.current = true;
            }}
            onBlur={commit}
            onKeyDown={(e) => {
              if (e.key === "Enter") commit();
              if (e.key === "Escape") { dirty.current = false; setDraft(value); }
            }}
          />
        </label>
        <p className="accent-popover-help">Press Enter to apply.</p>
      </div>
    </div>
  );
}
