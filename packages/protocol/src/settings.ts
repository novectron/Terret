import { CustomPalette, CustomPaletteId, HexColor, PaletteId } from "./palettes.ts";
import { DefaultsEdit, editDefaults, HarnessDefaults } from "./session-defaults.ts";
import { ShortcutOverrides, ShortcutPatch, patchShortcuts } from "./shortcuts.ts";
import { UpdatePolicy } from "./updates.ts";
import { ProjectMemoryMode } from "./project-memory.ts";
import { ChatScope } from "./chat-context.ts";
import { z } from "zod";

export const LastClientPolicy = z.enum(["keep-running", "stop-when-idle", "stop"]);
export type LastClientPolicy = z.infer<typeof LastClientPolicy>;

export const ThemePreference = z.enum(["system", "light", "dark"]);
export type ThemePreference = z.infer<typeof ThemePreference>;

export const Density = z.enum(["compact", "regular", "spacious"]);
export type Density = z.infer<typeof Density>;

/** Noto Sans ships with the app. "system" is the font Windows uses. */
export const Font = z.enum(["noto-sans", "system"]);
export type Font = z.infer<typeof Font>;

/** The first accent preset is the default. It stands for the palette's own accent, which is blue in Quartz. */
export const ACCENT_PRESETS = [
  { id: "blue", label: "Blue", hex: "#0a84ff" },
  { id: "purple", label: "Purple", hex: "#a550d6" },
  { id: "pink", label: "Pink", hex: "#f74f9e" },
  { id: "red", label: "Red", hex: "#ff453a" },
  { id: "orange", label: "Orange", hex: "#f7821b" },
  { id: "yellow", label: "Yellow", hex: "#ffc600" },
  { id: "green", label: "Green", hex: "#30b94d" },
  { id: "graphite", label: "Graphite", hex: "#8c8c8c" },
] as const;
export const DEFAULT_ACCENT = ACCENT_PRESETS[0].hex;

/** Core text plus the terret tools/list definitions, rounded for Settings. */

const RetentionDays = z.number().int().min(1);
const DelegationLimit = z.number().int().positive().nullable();
const Integrations = z.object({
  projectMemory: ProjectMemoryMode,
  chatAccess: ChatScope,
  /** Applies when a session next starts or resumes. */
  enabled: z.boolean(),
  syncConversations: z.boolean(),
  agentTeams: z.boolean(),
  delegation: z.boolean(),
  delegationChildren: DelegationLimit,
  delegationDepth: DelegationLimit,
});

const EditorSettings = z.object({
  preferred: z.string(),
  executable: z.string().trim(),
  vim: z.boolean().optional(),
  external: z.enum(["automatic", "preferred", "off"]).optional(),
});
const CliFields = z.object({ executable: z.string().trim(), extraArgs: z.string() });
export type CliSettings = z.infer<typeof CliFields>;

/** The record key is permanent, independent of the editable label and command. */
export const AcpAgentId = z.string().regex(/^acp-[a-z0-9]+(?:-[a-z0-9]+)*$/);
export function newAcpAgentId(): string {
  return "acp-" + crypto.randomUUID();
}

const credential = /api[_-]?key|token$|secret|pass(?:word|wd|phrase)|private[_-]?key|auth[_-]?(?:key|code)|authorization|credentials?|(?:^|[_-])(?:pwd|pass|bearer)$/i;
const literal = z.string().regex(/^[^\0]*$/);
export const AcpAgent = z.strictObject({
  mcpConfigFile: z.string().regex(/^[a-z]:[\\/][^:*?"<>|\0\r\n]+\.json$/i, "Choose a local JSON file.").optional(),
  displayName: z.string().trim().min(1),
  command: z.string().trim().regex(/^(?:[^\s\\/:"<>|?*\0]+|(?:[a-z]:[\\/]|\\\\)[^"<>|?*\0\r\n]+)$/i,
    "Enter a command name or full executable path."),
  args: z.array(literal.refine(arg => !arg.startsWith("-") || !credential.test(arg.split("=", 1)[0]!),
    "Keep credentials in the CLI.")),
  /** Ordinary configuration only. Settings are persisted and visible to clients. */
  env: z.record(z.string().regex(/^[a-z_][a-z0-9_]*$/i).refine(key => !credential.test(key),
    "Keep credentials in the CLI."), literal),
  enabled: z.boolean(),
});
export type AcpAgent = z.infer<typeof AcpAgent>;

function acpDefinitions<T extends z.ZodType>(definition: T) {
  // Zod records skip __proto__ before validating the key.
  return z.preprocess((value, ctx) => {
    if (value && typeof value === "object" && Object.hasOwn(value, "__proto__")) {
      ctx.addIssue({ code: "custom", message: "Invalid ACP agent ID" });
    }
    return value;
  }, z.record(AcpAgentId, definition));
}

export const NotificationSound = z.enum(["system", "off", "bell", "drop"]);
export type NotificationSound = z.infer<typeof NotificationSound>;

/** User settings, owned by the server and persisted in its store. */
const ModelFavorites = z.record(z.string(), z.array(z.string()));
const UpdateSettings = z.strictObject({ app: UpdatePolicy, harnesses: z.record(z.string().min(1), UpdatePolicy) });
export const Settings = z.object({
  updates: UpdateSettings.default({ app: "notify", harnesses: {} }),
  editor: EditorSettings.optional(),
  modelFavorites: ModelFavorites.default({}),
  defaults: HarnessDefaults.optional(),
  agents: z.record(z.string().min(1), CliFields),
  acpAgents: acpDefinitions(AcpAgent).default({}),
  profile: z
    .object({
      /** The name agents see in team threads. */
      name: z.string(),
    }),
  integrations: Integrations.extend({
    projectMemory: ProjectMemoryMode.default("propose"),
    chatAccess: ChatScope.default("referenced"),
    agentTeams: z.boolean().default(true),
    delegation: z.boolean().default(true),
    delegationChildren: DelegationLimit.default(null),
    delegationDepth: DelegationLimit.default(null),
  }),
  onboarding: z
    .object({
      completed: z.boolean(),
    }),
  server: z
    .object({
      /** What the server does once the last client disconnects. */
      onLastClientDisconnect: LastClientPolicy,
      continueAfterRestart: z.boolean(),
    }),
  /** Let each CLI name new conversations from their first prompt. */
  conversations: z.object({ autoTitle: z.boolean() }).default({ autoTitle: true }),
  checkpoints: z
    .object({
      retentionDays: RetentionDays,
    }),
  shortcuts: ShortcutOverrides,
  notifications: z
    .object({
      sound: NotificationSound,
      /** Windows notifications when a session you are not looking at finishes or needs you. */
      enabled: z.boolean(),
    }),
  appearance: z
    .object({
      theme: ThemePreference,
      dynamic: z.boolean(),
      /** Accent color as #rrggbb: one of ACCENT_PRESETS or a custom value. */
      accent: HexColor,
      palette: PaletteId,
      customPalettes: z.record(CustomPaletteId, CustomPalette),
      density: Density,
      font: Font,
      /** The font of agents' replies. */
      replyFont: Font,
    }),
});
export type Settings = z.infer<typeof Settings>;

export const defaultSettings = (): Settings => ({
  updates: { app: "notify", harnesses: {} },
  modelFavorites: {},
  agents: {},
  acpAgents: {},
  profile: { name: "" },
  integrations: { enabled: true, projectMemory: "propose", chatAccess: "referenced", syncConversations: false, agentTeams: true, delegation: true, delegationChildren: null, delegationDepth: null },
  onboarding: { completed: false },
  server: { onLastClientDisconnect: "keep-running", continueAfterRestart: false },
  conversations: { autoTitle: true },
  checkpoints: { retentionDays: 30 },
  shortcuts: {},
  notifications: { sound: "system", enabled: true },
  appearance: { theme: "system", dynamic: false, accent: DEFAULT_ACCENT, palette: "quartz", customPalettes: {},
    density: "regular", font: "noto-sans", replyFont: "noto-sans" },
});

/** A partial update: any subset of sections and keys. */
// Declared without defaults so an omitted key never overwrites a stored value.
export const SettingsPatch = z.object({
  updates: UpdateSettings.partial().optional(),
  editor: EditorSettings.partial().optional(),
  modelFavorite: z.object({ harness: z.string(), model: z.string().min(1), favorite: z.boolean() }).optional(),
  defaults: DefaultsEdit.optional(),
  agents: z.record(z.string().min(1), CliFields.partial()).optional(),
  /** Replace the entire definition by ID, or remove it with null. */
  acpAgents: acpDefinitions(AcpAgent.nullable()).optional(),
  profile: z.object({ name: z.string() }).partial().optional(),
  integrations: Integrations.partial().optional(),
  onboarding: z.object({ completed: z.boolean() }).partial().optional(),
  server: z.object({ onLastClientDisconnect: LastClientPolicy, continueAfterRestart: z.boolean() }).partial().optional(),
  conversations: z.object({ autoTitle: z.boolean() }).partial().optional(),
  checkpoints: z.object({ retentionDays: RetentionDays }).partial().optional(),
  appearance: z.object({ theme: ThemePreference, dynamic: z.boolean(), accent: HexColor, palette: PaletteId,
    /** Replace a custom palette by ID, or remove it with null. */
    customPalettes: z.record(CustomPaletteId, CustomPalette.nullable()),
    density: Density, font: Font, replyFont: Font }).partial().optional(),
  shortcuts: ShortcutPatch.optional(),
  notifications: z.object({ sound: NotificationSound, enabled: z.boolean() }).partial().optional(),
});
export type SettingsPatch = z.infer<typeof SettingsPatch>;

export function applySettingsPatch(current: Settings, patch: SettingsPatch): Settings {
  const agents = { ...current.agents };
  for (const [id, fields] of Object.entries(patch.agents ?? {})) {
    agents[id] = { ...(agents[id] ?? { executable: "", extraArgs: "" }), ...fields };
  }
  const acpAgents = { ...current.acpAgents };
  for (const [id, definition] of Object.entries(patch.acpAgents ?? {})) {
    if (definition === null) delete acpAgents[id];
    else acpAgents[id] = definition;
  }
  const customPalettes = { ...current.appearance.customPalettes };
  for (const [id, palette] of Object.entries(patch.appearance?.customPalettes ?? {})) {
    if (palette === null) delete customPalettes[id];
    else customPalettes[id] = palette;
  }
  const modelFavorites = { ...current.modelFavorites };
  if (patch.modelFavorite) {
    const { harness, model, favorite } = patch.modelFavorite;
    const ids = new Set(modelFavorites[harness]);
    if (favorite) ids.add(model);
    else ids.delete(model);
    modelFavorites[harness] = [...ids];
  }
  return Settings.parse({
    updates: {
      app: patch.updates?.app ?? current.updates.app,
      harnesses: { ...current.updates.harnesses, ...patch.updates?.harnesses },
    },
    editor: patch.editor ? { preferred: "", executable: "", ...current.editor, ...patch.editor } : current.editor,
    defaults: patch.defaults ? editDefaults(current.defaults, patch.defaults) : current.defaults,
    agents,
    acpAgents,
    modelFavorites,
    shortcuts: patchShortcuts(current.shortcuts, patch.shortcuts),
    profile: { ...current.profile, ...patch.profile },
    integrations: { ...current.integrations, ...patch.integrations },
    onboarding: { ...current.onboarding, ...patch.onboarding },
    server: { ...current.server, ...patch.server },
    conversations: { ...current.conversations, ...patch.conversations },
    checkpoints: { ...current.checkpoints, ...patch.checkpoints },
    appearance: { ...current.appearance, ...patch.appearance, customPalettes },
    notifications: { ...current.notifications, ...patch.notifications },
  });
}
