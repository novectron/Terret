import { harnessInfo, harnessPresentation } from "./harness-fixture.ts";
import { CLAUDE_MODES } from "../../../packages/harness-claude/src/modes.ts";
import { CODEX_MODES } from "../../../packages/harness-codex/src/modes.ts";
import { ModePicker } from "../src/renderer/shell/ModePicker.tsx";
import type { TerretClient } from "@terret/client-sdk";
import { HarnessCatalog, ModelOption, SessionSummary, selectedModel, type SessionSettings } from "@terret/protocol";
import React, { createElement, Fragment } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, onTestFinished, vi } from "vitest";
import { permissionModes } from "../src/renderer/shell/provider-model.ts";
import { ItemView } from "../src/renderer/transcript/ItemView.tsx";
import { useWorkspace } from "../src/renderer/state/workspace.ts";
import { useConnection } from "../src/renderer/state/connection.ts";
import { draftStore, setDrafts } from "../src/renderer/state/composer-drafts.ts";
import { emptyDraft } from "../src/renderer/shell/composer-input.ts";
import { SessionDefaults } from "../src/renderer/shell/SessionDefaults.tsx";
import { Composer } from "../src/renderer/shell/Composer.tsx";
import { ChatPanels } from "../src/renderer/shell/ChatPanels.tsx";
import * as popovers from "../src/renderer/ui/Popover.tsx";
import { composerAdapter, pickerOptions } from "../src/renderer/state/composer-adapters.ts";

vi.mock("../src/renderer/panels/TerminalPanel.tsx", () => ({ TerminalPanel: () => null }));

const claudeModes = ["default", "acceptEdits", "dontAsk", "plan", "bypassPermissions"];
const model = ModelOption.parse({ id: "opus", label: "Opus", isDefault: true, resolvedModel: "claude-opus-test", supportsFastMode: true,
  eligibleModes: [...claudeModes, "auto"], serviceTiers: [{ id: "priority", name: "Fast", description: "2x speed, increased usage" }] });
const other = ModelOption.parse({ id: "haiku", label: "Haiku", eligibleModes: claudeModes });
const settings: SessionSettings = { model: null, effort: null, mode: "default", planMode: false };
const speed = (harness: string, selected = model, patch: Partial<SessionSettings> = {}, configuredServiceTier?: string | null) => {
  const catalog = HarnessCatalog.parse({ models: [selected], configuredServiceTier, modes: [], defaultMode: "ask", commands: [], });
  return pickerOptions(composerAdapter(harnessInfo[harness]), { catalog, model: selected, settings: { ...settings, ...patch }, team: false, draft: false }).speed;
};
it("uses the selected Claude model's capabilities, including when the SDK reports its resolved ID", () => {
  const ids = ["default", "acceptEdits", "dontAsk", "plan", "auto", "bypassPermissions"];
  const catalog = HarnessCatalog.parse({ models: [model, other], defaultMode: "default", commands: [],
    modes: CLAUDE_MODES });
  for (const id of [null, "opus", "claude-opus-test", "haiku", "unlisted"]) {
    const selected = selectedModel(catalog, id);
    const supported = id !== "haiku" && id !== "unlisted";
    expect(permissionModes(catalog, selected, false).map(m => m.id)).toEqual(ids);
    expect(permissionModes(catalog, selected, false, harnessPresentation("claude")).find(m => m.id === "auto")?.disabledReason !== undefined).toBe(!supported);
    expect(!!selected?.supportsFastMode).toBe(supported);
  }
  expect(permissionModes(catalog, other, true, harnessPresentation("claude")).map(m => m.id)).toEqual(["ask", "auto-edit", "auto", "full-access"]);
});

it("checks Default for a team draft whether the configured Codex model is inherited or pinned", () => {
  const catalog = HarnessCatalog.parse({
    models: [{ ...model, id: "gpt-default", label: "GPT Default" }, { ...other, id: "gpt-configured", label: "GPT Configured" }],
    configuredModel: "gpt-configured", modes: [], defaultMode: "ask", commands: [],
  });
  let draft = { ...settings, effort: "high" };
  const choices = () => pickerOptions(composerAdapter(harnessInfo["codex"]), {
    catalog, model: selectedModel(catalog, draft.model), settings: draft, team: true, draft: true,
  }).models;
  expect(choices().filter(choice => choice.selected)).toMatchObject([{ label: "GPT Configured", badge: "Default" }]);
  expect(choices().filter(choice => choice.label === "GPT Configured")).toHaveLength(1);
  draft = { ...draft, model: "gpt-configured" };
  expect(choices().filter(choice => choice.selected)).toMatchObject([{ label: "GPT Configured", badge: "Default" }]);
  const inherited = choices().find(choice => choice.badge === "Default")!;
  expect(inherited.patch).toEqual({ model: null, effort: null, suspendedControls: { effort: "high" } });
  draft = { ...draft, ...inherited.patch };
  expect(choices().filter(choice => choice.selected)).toMatchObject([{ label: "GPT Configured", badge: "Default" }]);
  expect(selectedModel(catalog, draft.model)?.id).toBe("gpt-configured");
});

it("uses the Claude adapter's Default label once and shows configured and recommended team effort separately", () => {
  const claudeDefault = ModelOption.parse({
    ...model, id: "opus", label: "Opus 5.5",
    efforts: [{ id: "medium", label: "Medium" }, { id: "high", label: "High" }],
  });
  const catalog = HarnessCatalog.parse({
    models: [claudeDefault, other], defaultMode: "ask", modes: [], commands: [],
  });
  const options = pickerOptions(composerAdapter(harnessInfo["claude"]), {
    catalog, model: claudeDefault, settings, team: true, draft: true, reading: {
      effortInfo: { override: null, inherited: { source: "user", value: "medium" }, recommended: "high", effective: "medium" },
    },
  });
  expect(options.models.filter(choice => choice.selected)).toMatchObject([
    { label: "Opus 5.5", badge: "Default", patch: { model: null } },
  ]);
  expect(options.effortChip).toBe("Medium");
  expect(options.effort).toMatchObject({ current: 0, stops: [
    { label: "Medium", inherited: true, patch: { effort: null } },
    { label: "High", badge: "Recommended", patch: { effort: "high" } },
  ] });
  expect(options).not.toHaveProperty("speed");
  expect(options).not.toHaveProperty("ultracode");
});

it.each([false, true])("shows the session's Low pin over the Codex catalog's High (live %s)", live => {
  const high = { override: null, effective: "high", inherited: { value: "high", source: "user" as const }, recommended: "medium" };
  const gpt = ModelOption.parse({ id: "gpt", label: "GPT", efforts: [{ id: "low", label: "Low" }], effortInfo: high });
  const context = { catalog: null, team: false, draft: false,
    settings: { ...settings, effort: "low", ...(live && { effortInfo: { ...high, override: "low", effective: "low" } }) } };
  expect(pickerOptions(composerAdapter(harnessInfo["codex"]), context).effortChip).toBe("Low");
  expect(pickerOptions(composerAdapter(harnessInfo["codex"]), { ...context, model: gpt })).toMatchObject({
    effortChip: "Low", effort: { heading: "Low", current: 0 },
  });
});

it("exposes cooldown, inherited Fast, explicit Standard and multi-tier choices", () => {
  expect(speed("claude", model, { fastModeState: "on" })).toMatchObject({ toggle: { checked: true } });
  expect(speed("claude", model, { fastModeState: "cooldown" })).toMatchObject({ toggle: { title: expect.stringContaining("cooling down") } });
  expect(speed("claude", model, { fastModeDisabledReason: "extra_usage_disabled" })).toMatchObject({ toggle: { title: expect.stringContaining("extra usage disabled") } });
  expect(speed("claude", other)).toBeUndefined();
  const inherited = speed("codex", model, {}, "priority");
  expect(inherited).toMatchObject({ toggle: { checked: true, title: expect.stringContaining("2x speed") } });
  if (!inherited || !("toggle" in inherited)) throw new Error("Expected Fast toggle");
  expect(speed("codex", { ...model, defaultServiceTier: "priority" }, {}, null)).toMatchObject({ toggle: { checked: false } });
  const standard = inherited.toggle.change(false);
  expect(standard).toEqual({ adapterOptions: { serviceTier: null } });
  expect(speed("codex", model, { appliedServiceTier: "priority", ...standard }, "priority")).toMatchObject({ toggle: { checked: false } });
  expect(speed("codex", other)).toBeUndefined();
  const multiple = { ...model, serviceTiers: [{ id: "normal", standard: true, name: "Standard", description: "Normal speed" },
    ...model.serviceTiers!, { id: "rapid", name: "Rapid", description: "Available by request" }] };
  expect(speed("codex", multiple, standard, "priority")).toMatchObject({ choices: [
    { label: "Standard", title: "Normal speed", selected: true }, { label: "Fast", selected: false, badge: "Inherited" }, { label: "Rapid", selected: false },
  ] });
});
it("names a thought by its heading and leaves the summary setting to the composer", () => {
  const item = { kind: "reasoning", id: "r", turnId: "t", status: "completed", startedAt: 1, completedAt: 2, text: "**Checking files**\n\nA thought" } as const;
  const html = renderToStaticMarkup(createElement(ItemView, { item: { ...item, summaryLevel: "concise" }, harness: "codex" }));
  expect(html).toContain(">Checking files<");
  expect(html).not.toContain("Summary:");
  expect(renderToStaticMarkup(createElement(ItemView, { item, harness: "claude" }))).not.toContain("Summary:");
});

it("shares the effort control and exposes provider options through the adapter", () => {
  const workspace = useWorkspace.getState();
  vi.spyOn(React, "useSyncExternalStore").mockImplementation((_subscribe, read) => read());
  vi.spyOn(popovers, "Popover").mockImplementation(({ trigger, children }) =>
    createElement(Fragment, null, trigger({ open: true, toggle: vi.fn() }), children(vi.fn())));
  const onSettings = vi.fn();
  const render = (harness: string, defaultEffort: string | null = null, teamMember = false) => {
    const efforts = harness === "claude" ? [{ id: "high", label: "High" }, { id: "max", label: "Max" }] : [{ id: "ultra", label: "Ultra" }];
    const catalog = HarnessCatalog.parse({ models: [{ ...model, efforts, defaultEffort }], modes: [], defaultMode: "ask", commands: [], });
    useWorkspace.setState({ harnesses: Object.values(harnessInfo), catalogs: { [harness + "|work"]: { catalog } } });
    return renderToStaticMarkup(createElement(Composer, { target: { kind: "session", sessionId: "s", cwd: "work", harness,
      settings: { ...settings, effort: harness === "claude" ? "high" : "ultra", adapterOptions: { ultracode: true }, ...(defaultEffort && { effortInfo: {
        override: "high", effective: "high", inherited: { value: "max", source: "project" }, recommended: defaultEffort,
      } }) }, teamMember,
      working: false, fabricTurn: false }, onSettings, onSend: vi.fn() }));
  };
  try {
    const claude = render("claude");
    expect(claude).toContain('class="composer-effort">High<');
    expect(claude).toContain('role="radiogroup"');
    expect(claude).toContain("Ultracode");
    expect(claude).not.toContain("Recommended");
    const inherited = render("claude", "high");
    expect(inherited).toContain("Max · Default");
    expect(inherited).toContain("Recommended");
    expect(render("claude", null, true)).not.toContain("Ultracode");
    expect(render("codex")).toContain(">Ultra<");
    expect(render("codex")).not.toContain("Ultracode");
  } finally {
    useWorkspace.setState(workspace, true);
    vi.restoreAllMocks();
  }
});

it.each([
  { reply: "high", config: "max", shown: "High", source: "from this thread" },
  { reply: null, config: "max", shown: "Max", source: "from your CLI config" },
  { reply: null, config: undefined, shown: "Low", source: undefined },
])("labels the Codex effort as $shown from $source", ({ reply, config, shown, source }) => {
  const previous = useWorkspace.getState();
  vi.spyOn(React, "useSyncExternalStore").mockImplementation((_subscribe, read) => read());
  vi.spyOn(popovers, "Popover").mockImplementation(({ trigger, children }) =>
    createElement(Fragment, null, trigger({ open: true, toggle: vi.fn() }), children(vi.fn())));
  const codex = ModelOption.parse({ id: "gpt", label: "GPT", isDefault: true, defaultEffort: "low",
    effortInfo: { override: null, effective: config ?? "low", recommended: "low", inherited: { value: config ?? "low", source: config ? "user" : "model" } }, efforts: [
    { id: "low", label: "Low" }, { id: "high", label: "High" }, { id: "max", label: "Max" },
  ] });
  const catalog = HarnessCatalog.parse({ models: [other, codex], configuredEffort: config, modes: [], defaultMode: "ask",
    commands: [] });
  const nativeEffort = config ? "Max" : "Low";
  const choice: SessionSettings = { ...settings, mode: "ask", model: "gpt", effortInfo: { override: null, effective: reply ?? config ?? "low", recommended: "low",
    inherited: { value: reply ?? config ?? "low", source: reply ? "thread" : config ? "user" : "model" } } };
  const target = { kind: "session", sessionId: "s", cwd: "work", harness: "codex", settings: choice,
    teamMember: false, working: false, fabricTurn: false } as const;
  const onSettings = vi.fn(), onSend = vi.fn();
  try {
    draftStore.setState({ launch: { projectId: null, harness: "codex" } });
    useWorkspace.setState({ harnesses: Object.values(harnessInfo), catalogs: { "codex|work": { catalog }, "codex|": { catalog } } });
    const draft = renderToStaticMarkup(createElement(Composer, { target: { kind: "new" }, onSettings, onSend }));
    expect(draft).toContain(`class="composer-effort">${nativeEffort}<`);
    const html = renderToStaticMarkup(createElement(Composer, { target, onSettings, onSend }));
    expect(html).toContain(`class="composer-effort">${shown}<`);
    expect(html).toMatch(new RegExp(shown + " · (Recommended · )?Default"));
    if (source) expect(html).toContain(`Default · ${source}`);
    expect(html).toContain('title="Low · Recommended');
    expect(html).toContain('aria-label="Recommended"');
    expect(renderToStaticMarkup(createElement(SessionDefaults))).toContain(config
      ? "Use CLI default · Max (from your CLI config)" : "Use CLI default · Low");

    const summary = SessionSummary.parse({ id: "s", harness: "codex", title: "Session", projectId: "p", cwd: "work",
      settings: { ...choice, effort: "medium" }, status: "idle", nativeId: "thread", createdAt: 0, updatedAt: 0, archived: false,
      pendingRequests: 0, worktree: null });
    useWorkspace.setState({ selectedSessionId: "s", sessions: { s: summary } });
    expect(renderToStaticMarkup(createElement(ChatPanels))).toContain(`<dt>Effort</dt><dd>${shown}</dd>`);
  } finally {
    useWorkspace.setState(previous, true);
    vi.restoreAllMocks();
  }
});

it("shows the Claude CLI default and lists every user-configured model by its settings key", () => {
  const previous = useWorkspace.getState();
  vi.spyOn(React, "useSyncExternalStore").mockImplementation((_subscribe, read) => read());
  const catalog = HarnessCatalog.parse({ models: [model], configuredEffort: "max",
    configuredModelEfforts: { [model.resolvedModel!]: "medium", "other-model": "high" },
    modes: [], defaultMode: "default", commands: [] });
  try {
    draftStore.setState({ launch: { projectId: null, harness: "claude" } });
    useWorkspace.setState({ catalogs: { "claude|": { catalog } } });
    const html = renderToStaticMarkup(createElement(SessionDefaults));
    expect(html).toMatch(/aria-label="Effort"[^>]*><option[^>]*>CLI default</);
    expect(html).toContain(`${model.resolvedModel} · Medium`);
    expect(html).toContain("other-model · High");
    expect(html).not.toContain("Use CLI default · Max");
  } finally {
    useWorkspace.setState(previous, true);
    vi.restoreAllMocks();
  }
});

it("blocks Send and offers setup for inherited sandboxed Codex permissions", () => {
  const previous = useWorkspace.getState(), drafts = draftStore.getState(), connection = useConnection.getState();
  vi.spyOn(React, "useSyncExternalStore").mockImplementation((_subscribe, read) => read());
  vi.spyOn(popovers, "Popover").mockImplementation(({ trigger, children }) =>
    createElement(Fragment, null, trigger({ open: true, toggle: vi.fn() }), children(vi.fn())));
  try {
    useConnection.setState({ state: "open" });
    setDrafts({ new: { ...emptyDraft, text: "first" } });
    for (const defaultMode of ["ask", "read-only", "full-access"]) {
      const catalog = HarnessCatalog.parse({ models: [], modes: [{ id: defaultMode, label: defaultMode, native: defaultMode, description: "" }],
        defaultMode, commands: [], windowsSandbox: "notConfigured" });
      draftStore.setState({ launch: { projectId: "p", harness: "codex" } });
      useWorkspace.setState({ harnesses: [harnessInfo.codex!],
        projects: [{ id: "p", name: "Work", path: "work", createdAt: 0 }], catalogs: { "codex|work": { catalog } } });
      const html = renderToStaticMarkup(createElement(Composer, { target: { kind: "new" }, onSettings: vi.fn(), onSend: vi.fn() }));
      expect(html).toContain("Set up in CLI");
      expect(/class="composer-send-reason" role="status"><span>Windows sandbox needs setup/.test(html)).toBe(defaultMode !== "full-access");
      expect(/aria-label="Send"[^>]*aria-describedby=/.test(html)).toBe(defaultMode !== "full-access");
      expect(/aria-label="Send"[^>]*disabled/.test(html)).toBe(defaultMode !== "full-access");
    }
  } finally {
    useConnection.setState(connection, true);
    draftStore.setState(drafts, true);
    useWorkspace.setState(previous, true);
    vi.restoreAllMocks();
  }
});

it.each(["claude", "codex"])("shows only %s defaults, including catalog effort and style choices", harness => {
  const previous = useWorkspace.getState();
  vi.spyOn(React, "useSyncExternalStore").mockImplementation((_subscribe, read) => read());
  const catalog = HarnessCatalog.parse({ models: [{ ...model, efforts: [{ id: "ultra", label: "Ultra" }] }],
    modes: [], defaultMode: "default", commands: [], outputStyles: ["Learning"] });
  try {
    draftStore.setState({ launch: { projectId: null, harness } });
    useWorkspace.setState({ harnesses: [harnessInfo[harness]!],
      catalogs: { [harness + "|"]: { catalog } } });
    const html = renderToStaticMarkup(createElement(SessionDefaults));
    for (const label of ["Fast mode", "Ultracode", "Output style", "Learning"]) expect(html.includes(label)).toBe(harness === "claude");
    for (const label of ["Service tier", "Reasoning summary", "Detailed"]) expect(html.includes(label)).toBe(harness === "codex");
    expect(html).toContain("Use CLI default");
    expect(html).toMatch(/aria-label="Model"[^>]*><span>Opus<\/span>/);
    expect(html).toContain(">Ultra<");
  } finally {
    useWorkspace.setState(previous, true);
    vi.restoreAllMocks();
  }
});

it("keeps the Defaults Effort select and open Claude composer menus populated during a shared reload", async () => {
  const workspace = useWorkspace.getState(), connection = useConnection.getState();
  onTestFinished(() => {
    useWorkspace.setState(workspace, true);
    useConnection.setState(connection, true);
    vi.restoreAllMocks();
  });
  vi.spyOn(React, "useSyncExternalStore").mockImplementation((_subscribe, read) => read());
  vi.spyOn(popovers, "Popover").mockImplementation(({ trigger, children }) =>
    createElement(Fragment, null, trigger({ open: true, toggle: vi.fn() }), children(vi.fn())));
  const catalog = HarnessCatalog.parse({
    models: [{ ...model, efforts: [{ id: "high", label: "High" }] }, other],
    modes: [{ id: "default", label: "Ask permissions", native: "default", description: "" }],
    defaultMode: "default", commands: [],
  });
  const first = Promise.withResolvers<HarnessCatalog>(), second = Promise.withResolvers<HarnessCatalog>();
  const request = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  useConnection.setState({ state: "open", client: { request } as unknown as TerretClient });
  const project = { id: "p", path: "Work" };
  draftStore.setState({ launch: { projectId: null, harness: "claude" } });
  useWorkspace.setState({ catalogs: { "claude|work": { catalog } } });
  const render = () => [
    renderToStaticMarkup(createElement(SessionDefaults, { project })),
    renderToStaticMarkup(createElement(Composer, { target: { kind: "session", sessionId: "s", cwd: "work", harness: "claude",
      settings, working: false, fabricTurn: false }, onSettings: vi.fn(), onSend: vi.fn() })),
  ];
  const before = render();
  expect(before[0]).toMatch(/<select aria-label="Effort"[^>]*>.*<option value="0">High<\/option><\/select>/);
  for (const label of ["Haiku", "Ask permissions", "High"]) expect(before[1]).toContain(`>${label}</span>`);

  workspace.invalidateCatalogs("claude");
  workspace.ensureCatalog("claude", "Work");
  workspace.ensureCatalog("claude", "work");
  expect(request).toHaveBeenCalledTimes(1);
  expect(render()).toEqual(before);

  workspace.invalidateCatalogs("claude");
  workspace.ensureCatalog("claude", "work");
  expect(request).toHaveBeenCalledTimes(1);
  first.resolve({ ...catalog, models: [], modes: [] });
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
  expect(render()).toEqual(before);

  second.resolve(structuredClone(catalog));
  await vi.waitFor(() => expect(useWorkspace.getState().catalogs["claude|work"]?.loading).toBeFalsy());
  expect(render()).toEqual(before);
});

it("resets a saved draft's provider choices when switching CLIs before the catalog loads", () => {
  const workspace = useWorkspace.getState();
  try {
    workspace.updateDraft({ harness: "claude", model: "opus", adapterOptions: { fastMode: true, ultracode: true }, mode: "bypassPermissions" });
    workspace.updateDraft({ harness: "codex" });
    expect(draftStore.getState().launch.mode).toBeUndefined();
    expect(draftStore.getState().launch.model).toBeUndefined();
    expect(draftStore.getState().launch.planMode).toBeUndefined();
    expect(draftStore.getState().launch.adapterOptions?.fastMode).toBeUndefined();
    expect(draftStore.getState().launch.adapterOptions?.ultracode).toBeUndefined();
    workspace.updateDraft({ adapterOptions: { serviceTier: "priority" }, mode: "auto" });
    workspace.updateDraft({ harness: "claude" });
    expect(draftStore.getState().launch.mode).toBeUndefined();
    expect(draftStore.getState().launch.adapterOptions?.serviceTier).toBeUndefined();
  } finally { useWorkspace.setState(workspace, true); }
});

it.each(["sign-in", "reconnect"])("refreshes a failed catalog in the same draft after %s", async recovery => {
  const workspace = useWorkspace.getState(), connection = useConnection.getState();
  onTestFinished(() => { useWorkspace.setState(workspace, true); useConnection.setState(connection, true); });
  const catalog = HarnessCatalog.parse({ models: [model], commands: [], modes: [], defaultMode: "ask", });
  const load = vi.fn().mockRejectedValueOnce(new Error("Could not load")).mockResolvedValue(catalog);
  const request = async (method: string) => {
    if (method === "harness.catalog") return load();
    if (method === "harness.probe") return { auth: { state: "signed-in" } };
    return method === "harness.list" ? [{ id: "claude" }] : [];
  };
  useConnection.setState({ state: "open", client: { request } as unknown as TerretClient });
  useWorkspace.setState({ catalogs: {}, probes: {}, harnesses: [{ id: "claude" } as typeof workspace.harnesses[number]] });
  workspace.ensureCatalog("claude", "");
  await vi.waitFor(() => expect(useWorkspace.getState().catalogs["claude|"]?.error).toBe("Could not load"));
  if (recovery === "sign-in") await workspace.refreshProbes("claude");
  else await workspace.load();
  workspace.ensureCatalog("claude", "");
  await vi.waitFor(() => expect(workspace.catalog("claude", "")).toEqual(catalog));
});

it.each(["claude", "codex"])("parks unsupported %s pins and reapplies them on a capable model", harness => {
  const opus = { ...model, efforts: [{ id: "high", label: "High" }] };
  const catalog = HarnessCatalog.parse({ models: [opus, other], defaultMode: "ask", modes: [], commands: [], });
  const pins = harness === "claude" ? { fastMode: true, ultracode: true } : { serviceTier: "priority" };
  let current: SessionSettings = { ...settings, model: "opus", effort: "high", adapterOptions: { ...pins } };
  const choose = (id: string) => {
    const options = pickerOptions(composerAdapter(harnessInfo[harness]), { catalog, model: selectedModel(catalog, current.model), settings: current, team: false, draft: false });
    const patch = options.models.find(m => m.id === id)!.patch;
    current = { ...current, ...patch, adapterOptions: { ...current.adapterOptions, ...patch.adapterOptions } };
  };
  choose("haiku");
  expect(current).toMatchObject({ effort: null, suspendedControls: { effort: "high", adapterOptions: pins },
    adapterOptions: harness === "claude" ? { fastMode: false, ultracode: false } : { serviceTier: null } });
  choose("");
  expect(current).toMatchObject({ effort: "high", adapterOptions: pins, suspendedControls: {} });
});

it.each([...CLAUDE_MODES.map(option => ({ ...option, harness: "claude" })),
  ...CODEX_MODES.map(option => ({ ...option, harness: "codex" }))])("shows the $label permission icon, native wording and risk tint", option => {
  const popup = vi.spyOn(popovers, "Popover").mockImplementation(({ trigger, children }) =>
    createElement(Fragment, null, trigger({ open: true, toggle() {} }), children(() => {})));
  try {
    const html = renderToStaticMarkup(createElement(ModePicker, { mode: option.id, modes: [option], icons: harnessPresentation(option.harness).permissionIcons, onChange() {} }));
    expect(html).toContain("Permissions: " + option.label.replaceAll("\u0027", "&#x27;") + ". " + option.description);
    expect(html).toContain('class="menu-description">' + option.description);
    expect(html).toContain(option.dangerous ? "lucide-shield-off" : option.id === "auto" ? "lucide-shield-check" :
      option.id === "acceptEdits" ? "lucide-pencil" : option.id === "dontAsk" ? "lucide-settings-2" : "lucide-lock-keyhole");
    expect(html.includes("permission-risk")).toBe(option.dangerous);
  } finally { popup.mockRestore(); }
});

it("shows Claude's environment effort over a draft pin even when its source is ambiguous", () => {
  const modes = ["medium", "high"].map(id => ({ id, label: id }));
  const options = pickerOptions(composerAdapter(harnessInfo["claude"]), { catalog: null, model: { ...model, efforts: modes }, team: false,
    draft: true, settings: { ...settings, effort: "high" }, reading: { validated: true, effortInfo: {
      environmentLocked: true, inherited: { value: "medium" }, recommended: "medium", effective: "medium", override: null,
    } } });
  expect(options.effortChip).toBe("medium");
  expect(options.effort?.stops).toMatchObject([{ inherited: true }, { disabled: true }]);
});

it("follows the tagged effort, leaves an unknown default unselected, and explains environment overrides", () => {
  const model = ModelOption.parse({ id: "test", label: "Test", efforts: ["low", "medium", "high"].map(id => ({ id, label: id })) });
  const controls = (value: string, environment = false, effort: string | null = null) => pickerOptions(composerAdapter(harnessInfo["codex"]), {
    model, catalog: null, draft: true, team: false, settings: { ...settings, effort,
      effortInfo: { inherited: { source: environment ? "environment" : "user", value }, effective: value, recommended: "low", override: null } },
  }).effort!;
  const pin = controls("medium").stops[2]!.patch.effort!;
  expect(pin).toBe("high");
  expect(controls("medium", false, pin).current).toBe(2);
  const cleared = controls("medium", false, pin).stops[1]!.patch.effort!;
  expect(cleared).toBeNull();
  expect(controls("low", false, cleared).current).toBe(0);
  expect(controls("unknown")).toMatchObject({ heading: "Default", current: -1 });
  expect(controls("unknown").stops.every(s => !s.inherited)).toBe(true);
  expect(controls("medium", true, pin)).toMatchObject({ current: 1, stops: [
    { disabled: true, title: "Cannot override the environment" }, { inherited: true, title: "from environment" }, { disabled: true },
  ] });
});
