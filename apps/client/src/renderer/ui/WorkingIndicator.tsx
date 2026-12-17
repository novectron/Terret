import type { CSSProperties } from "react";
import { useHarnessPalette } from "./harness-colors.ts";
import "./working-indicator.css";

/**
 * The shared "working" mark: three dots that brighten in turn, in the accent.
 * Only the sidebar exposes it as a named image; in the transcript it is decorative.
 */
export function WorkingIndicator({ sidebar = false, harness }: { sidebar?: boolean; harness?: string }) {
  const palette = useHarnessPalette(harness);
  const style = palette && { "--accent": palette("accent") } as CSSProperties;
  return (
    <span className="working-indicator" data-sidebar={sidebar || undefined}
      aria-hidden={sidebar ? undefined : true} role={sidebar ? "img" : undefined}
      aria-label={sidebar ? "Working" : undefined} title={sidebar ? "Working" : undefined} style={style}>
      <span className="working-indicator-track">
        <span /><span /><span />
      </span>
    </span>
  );
}
