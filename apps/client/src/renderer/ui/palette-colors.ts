import { PaletteColors, type CustomPalette } from "@terret/protocol";

export type Mode = "light" | "dark";
export type ColorName = keyof PaletteColors;

export const COLOR_LABELS: Record<ColorName, string> = {
  "bg-window": "Background", "bg-sidebar": "Sidebar", "bg-elevated": "Menus and cards",
  "bg-secondary": "Quiet fill", "bg-tertiary": "Strong fill", "bg-input": "Fields",
  label: "Text", "label-secondary": "Secondary text", "label-tertiary": "Faint text",
  separator: "Separators", "separator-strong": "Control borders",
  "theme-accent": "Accent", green: "Success", orange: "Attention", amber: "Warning", red: "Problem", blue: "Information",
};
export const COLOR_NAMES = Object.keys(COLOR_LABELS) as ColorName[];

/** WCAG relative luminance. */
function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map(i => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** Picks black or white text for a background color. */
export function contrastOn(hex: string): string {
  return luminance(hex) > 0.179 ? "#000000" : "#ffffff";
}

const GROUNDS = ["bg-window", "bg-sidebar", "bg-elevated", "bg-secondary"] as const;
const TEXTS = ["label", "label-secondary", "label-tertiary", "green", "orange", "amber", "red"] as const;

/** Text needs a contrast of 4.5. The accent and the information color mark controls, which need 3. */
export function paletteProblems(palette: Pick<CustomPalette, Mode>): string[] {
  return (["light", "dark"] as const).flatMap(mode => {
    const colors = palette[mode];
    const weak = (least: number) => (name: ColorName) => {
      const grounds = GROUNDS.filter(ground => {
        const [dark, light] = [luminance(colors[name]), luminance(colors[ground])].sort((a, b) => a - b);
        return (light! + 0.05) / (dark! + 0.05) < least;
      });
      return grounds.length ? [`${COLOR_LABELS[name]} is hard to see on ${grounds.map(g => COLOR_LABELS[g].toLowerCase()).join(", ")} in ${mode}.`] : [];
    };
    return [...TEXTS.flatMap(weak(4.5)), ...(["theme-accent", "blue"] as const).flatMap(weak(3))];
  });
}

/** The same kind of rules as palettes.css. IDs and colors are restricted by the protocol schema. */
export function paletteCss(palettes: Record<string, CustomPalette>): string {
  return Object.entries(palettes).flatMap(([id, palette]) => (["light", "dark"] as const).map(mode => {
    const colors = COLOR_NAMES.map(name => `--${name}: ${palette[mode][name]};`).join(" ");
    // The other tokens, such as hover and shadows, come from Quartz.
    return `[data-palette="${id}"][data-theme="${mode}"] { ${colors} --theme-accent-contrast: ${contrastOn(palette[mode]["theme-accent"])}; }`;
  })).join("\n");
}

/** A palette's colors as solid hex values. Transparent ones are mixed with the window background. */
export function readPalette(id: string): Pick<CustomPalette, Mode> {
  const context = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
  // Colors a palette leaves out must come from Quartz in the same mode, not from the window's mode.
  const base = document.body.appendChild(document.createElement("div"));
  const probe = base.appendChild(document.createElement("div"));
  base.dataset.palette = "quartz";
  probe.dataset.palette = id;
  const read = (mode: Mode) => {
    base.dataset.theme = probe.dataset.theme = mode;
    const css = getComputedStyle(probe);
    const paint = (name: string) => {
      context.fillStyle = css.getPropertyValue("--" + name).trim();
      context.fillRect(0, 0, 1, 1);
    };
    return PaletteColors.parse(Object.fromEntries(COLOR_NAMES.map(name => {
      paint("bg-window");
      paint(name);
      const rgb = [...context.getImageData(0, 0, 1, 1).data].slice(0, 3);
      return [name, "#" + rgb.map(c => c.toString(16).padStart(2, "0")).join("")];
    })));
  };
  try { return { light: read("light"), dark: read("dark") }; }
  finally { base.remove(); }
}
