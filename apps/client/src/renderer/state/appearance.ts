import { applySettingsPatch, DEFAULT_ACCENT, defaultSettings, type Settings, type SettingsPatch } from "@terret/protocol";
import { useEffect, useLayoutEffect, useState } from "react";
import type { SystemAppearance } from "../../shared/bridge.ts";
import { contrastOn, paletteCss } from "../ui/palette-colors.ts";
import { useConnection } from "./connection.ts";

const SAVED = "terret.look";
const STYLE_ID = "custom-palettes";

type Look = Pick<Settings["appearance"], "palette" | "density" | "font" | "replyFont"> & { css: string };

function show({ css, ...look }: Look) {
  let style = document.getElementById(STYLE_ID);
  if (!style) {
    style = document.createElement("style");
    style.id = STYLE_ID;
    // Last in the head, so these rules override the Quartz ones in palettes.css.
    document.head.append(style);
  }
  style.textContent = css;
  // Terminals and diagrams watch these attributes, so the colors must be in place first.
  Object.assign(document.documentElement.dataset, look);
}

function paintWindow() {
  const css = getComputedStyle(document.documentElement);
  window.terret.setWindowColors({
    background: css.getPropertyValue("--bg-window").trim(),
    symbolColor: css.getPropertyValue("--label").trim(),
  });
}

/** Settings arrive after the first paint, so use the last look until then. */
export function restoreAppearance(): void {
  const saved = localStorage.getItem(SAVED);
  if (!saved) return;
  const { theme, ...look } = JSON.parse(saved) as Look & Pick<Settings["appearance"], "theme">;
  show(look);
  if (theme !== "system") document.documentElement.dataset.theme = theme;
  window.terret.setThemeSource(theme);
  paintWindow();
}

export function useAppearance(preview: SettingsPatch["appearance"]): void {
  const [system, setSystem] = useState<SystemAppearance | undefined>();
  const appearance = useConnection((s) => s.settings?.appearance);
  const theme = preview?.theme ?? appearance?.theme;
  const accent = preview?.accent ?? appearance?.accent ?? DEFAULT_ACCENT;

  useEffect(() => {
    void window.terret.getSystem().then(setSystem);
    return window.terret.onSystemChange(setSystem);
  }, []);

  useEffect(() => {
    if (theme) window.terret.setThemeSource(theme);
  }, [theme]);

  useLayoutEffect(() => {
    if (!system) return;
    const root = document.documentElement;
    root.dataset.reducedMotion = String(system.reducedMotion);
    // Keep the restored look until the settings arrive.
    if (!appearance || !theme) return;
    const dark = theme === "system" ? system.dark : theme === "dark";
    root.dataset.theme = dark ? "dark" : "light";
    const { palette, customPalettes, density, font, replyFont } = applySettingsPatch({ ...defaultSettings(), appearance }, { appearance: preview }).appearance;
    const look: Look = { palette, density, font, replyFont, css: paletteCss(customPalettes) };
    show(look);
    if (!preview) localStorage.setItem(SAVED, JSON.stringify({ ...look, theme }));
    const own = accent === DEFAULT_ACCENT;
    root.style.setProperty("--terret-accent", own ? null : accent);
    root.style.setProperty("--terret-accent-contrast", own ? null : contrastOn(accent));
    paintWindow();
  }, [system, theme, accent, appearance, preview]);
}
