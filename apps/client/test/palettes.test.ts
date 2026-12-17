import { readFileSync } from "node:fs";
import { PALETTES } from "@terret/protocol";
import { expect, it } from "vitest";
import { harnessBranding } from "../src/renderer/harness-presentation.ts";
import { contrastOn } from "../src/renderer/ui/palette-colors.ts";
import { TITLEBAR } from "../src/shared/bridge.ts";

const css = readFileSync(new URL("../src/renderer/ui/palettes.css", import.meta.url), "utf8");

function declared(palette: string, theme: string) {
  const block = css.split(`[data-palette="${palette}"][data-theme="${theme}"] {`)[1]?.split("}")[0] ?? "";
  return Object.fromEntries([...block.matchAll(/--([\w-]+): ([^;]+);/g)].map(([, name, value]) => [name!, value!]));
}

type Color = [number, number, number, number];
function parse(value: string): Color {
  if (/^#[\da-f]{6}$/i.test(value)) return [...[1, 3, 5].map(i => parseInt(value.slice(i, i + 2), 16)), 1] as Color;
  const rgba = /^rgba\((\d+), (\d+), (\d+), ([\d.]+)\)$/.exec(value);
  if (!rgba) throw Error("Expected a color: " + value);
  return rgba.slice(1).map(Number) as Color;
}

function contrast(text: string, ground: string) {
  const bottom = parse(ground), top = parse(text);
  const luminance = (color: number[]) => {
    const [r, g, b] = color.map(channel => {
      const c = channel / 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };
  const mixed = [0, 1, 2].map(i => top[i]! * top[3] + bottom[i]! * (1 - top[3]));
  const [dark, light] = [luminance(mixed), luminance(bottom.slice(0, 3))].sort((a, b) => a - b);
  return (light! + 0.05) / (dark! + 0.05);
}

for (const { id } of PALETTES) {
  it.each(["light", "dark"] as const)(`keeps ${id} readable in %s`, theme => {
    const own = declared(id, theme);
    // A preview would show the active palette's color for anything missing here.
    for (const color of ["bg-sidebar", "label-tertiary", "theme-accent"]) expect(own).toHaveProperty(color);
    const colors: Record<string, string> = { ...declared("quartz", theme),
      label: TITLEBAR.symbols[theme], "bg-window": TITLEBAR.background[theme], ...id !== "quartz" && own };
    const check = (text: string, ground: string, least: number) =>
      expect(contrast(colors[text] ?? text, colors[ground] ?? ground), `${text} on ${ground}`).toBeGreaterThanOrEqual(least);
    for (const ground of ["bg-window", "bg-sidebar", "bg-elevated", "bg-secondary"]) {
      for (const text of ["label", "label-secondary", "label-tertiary", "red", "orange", "amber", "green"]) check(text, ground, 4.5);
      check("theme-accent", ground, 3);
      check("blue", ground, 3);
      for (const harness of Object.values(harnessBranding)) check(harness[theme].accent, ground, 3);
    }
    // Gray text also sits on tinted prompt bubbles.
    for (const harness of Object.values(harnessBranding)) check("label-tertiary", harness[theme].bubble, 4.5);
    expect(colors["theme-accent-contrast"]).toBe(contrastOn(colors["theme-accent"]!));
    // The window frame takes these two as plain hex colors.
    for (const color of ["label", "bg-window"]) expect(colors[color]).toMatch(/^#[\da-f]{6}$/i);
  });
}
