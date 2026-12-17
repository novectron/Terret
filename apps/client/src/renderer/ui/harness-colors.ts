import type { CSSProperties } from "react";
import { useConnection } from "../state/connection.ts";

import { harnessBranding, type Colors } from "../harness-presentation.ts";

/** Let the window's color-scheme pick the shade even when the OS theme changes. */
export function harnessPalette(harness?: string) {
  if (!harness || !Object.hasOwn(harnessBranding, harness)) return;
  const { light, dark } = harnessBranding[harness]!;
  return (role: keyof Colors) => `light-dark(${light[role]}, ${dark[role]})`;
}

export function useHarnessPalette(harness?: string) {
  const enabled = useConnection(s => !!harness && !!s.settings?.appearance.dynamic);
  return enabled ? harnessPalette(harness) : undefined;
}

export function useHarnessColors(harness?: string) {
  const shade = useHarnessPalette(harness);
  if (!shade) return;
  return {
    "data-chat-harness": harness,
    style: {
      "--harness-accent": shade("accent"),
      "--harness-button-text": shade("buttonText"),
      "--prompt-bg": shade("bubble"),
      "--prompt-text": shade("bubbleText"),
    } as CSSProperties,
  };
}
