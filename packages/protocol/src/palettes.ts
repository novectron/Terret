import { z } from "zod";

/** Named color themes. Each one has a light and a dark version. The first is the default. */
export const PALETTES = [
  { id: "quartz", label: "Quartz" },
  { id: "studio", label: "Studio" },
  { id: "harbor", label: "Harbor" },
  { id: "paper", label: "Paper" },
  { id: "contrast", label: "High contrast" },
] as const;

export const CustomPaletteId = z.string().regex(/^custom-[a-z0-9]+(?:-[a-z0-9]+)*$/);
export const PaletteId = z.union([z.enum(PALETTES.map(p => p.id)), CustomPaletteId]);
export type PaletteId = z.infer<typeof PaletteId>;

export const HexColor = z.string().regex(/^#[0-9a-fA-F]{6}$/, "Expected a color like #0a84ff");

/** The colors a custom palette sets. Each key is the name of its CSS token. */
export const PaletteColors = z.strictObject({
  "bg-window": HexColor, "bg-sidebar": HexColor, "bg-elevated": HexColor,
  "bg-secondary": HexColor, "bg-tertiary": HexColor, "bg-input": HexColor,
  label: HexColor, "label-secondary": HexColor, "label-tertiary": HexColor,
  separator: HexColor, "separator-strong": HexColor,
  "theme-accent": HexColor, green: HexColor, orange: HexColor, amber: HexColor, red: HexColor, blue: HexColor,
});
export type PaletteColors = z.infer<typeof PaletteColors>;

export const CustomPalette = z.strictObject({
  name: z.string().trim().min(1).max(40), light: PaletteColors, dark: PaletteColors,
});
export type CustomPalette = z.infer<typeof CustomPalette>;
