import { describe, expect, it } from "vitest";
import { ModelOption, preferredMode, resolveDefaults, type HarnessCatalog, type ModeOption } from "../src/index.ts";

const model = (id: string, eligible = true) => ModelOption.parse({
  id, label: id, isDefault: id === "base",
  eligibleModes: eligible ? ["ask", "auto", "review-actions"] : ["ask"],
});
const auto = (extra: Partial<ModeOption> = {}): ModeOption => ({ id: "auto", label: "Auto", description: "", dangerous: false, native: "auto", preferred: true, ...extra });
const catalog = (modes: ModeOption[], extra: Partial<HarnessCatalog> = {}): HarnessCatalog =>
  ({ models: [model("base", true), model("small", false)], modes, commands: [], ...extra });

describe("preferredMode", () => {
  it("prefers Auto when the CLI offers it and nothing blocks it", () => {
    expect(preferredMode(catalog([auto({ id: "review-actions" })]))).toBe("review-actions");
    expect(preferredMode(catalog([auto()]), "base")).toBe("auto");
  });

  it.each([
    ["no catalog", null, undefined],
    ["no Auto mode", catalog([]), undefined],
    ["an organization policy", catalog([auto({ disabledReason: "Blocked" })]), undefined],
    ["a model without Auto", catalog([auto()]), "small"],
    ["a sandbox that is not ready", catalog([auto({ defaultUnavailable: true })]), undefined],
  ] as const)("leaves the mode to the CLI with %s", (_, value, chosen) => {
    expect(preferredMode(value, chosen)).toBeUndefined();
  });
});

describe("resolveDefaults", () => {
  it("skips a disabled inherited mode and falls through to an eligible layer, while keeping explicit draft choices", () => {
    const ask: ModeOption = { id: "ask", label: "Ask", description: "", dangerous: false, native: "ask" };
    const value = catalog([auto({ disabledReason: "Blocked by org policy" }), ask]);
    expect(resolveDefaults("claude", {}, { claude: { mode: "auto" } }, { claude: { mode: "ask" } }, value).mode).toBe("ask");
    expect(resolveDefaults("claude", {}, { claude: { mode: "auto" } }, undefined, value).mode).toBeUndefined();
    expect(resolveDefaults("claude", { mode: "auto" }, undefined, { claude: { mode: "ask" } }, value).mode).toBe("auto");
  });
});
