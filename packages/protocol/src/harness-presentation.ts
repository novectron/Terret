import { z } from "zod";
import { ReviewEffort } from "./code-review.ts";
import { SessionAvailability, PermissionMode, TeamPermission, ReasoningSummaryLevel, WindowsSandboxReadiness } from "./harness.ts";

import { CustomPermissionEditor } from "./workspace-permissions.ts";

const strings = z.array(z.string());
const messages = z.record(z.string(), z.string());
const launchField = z.discriminatedUnion("control", [
  z.object({ key: z.string(), label: z.string(), control: z.literal("text"), suggestions: z.enum(["agents", "providers"]).optional() }),
  z.object({ key: z.string(), label: z.string(), control: z.enum(["multiline", "lines", "flags"]) }),
  z.object({ key: z.string(), label: z.string(), control: z.literal("choices"), choices: strings }),
  z.object({ key: z.string(), label: z.string(), control: z.literal("select"), source: z.enum(["profiles", "webSearch"]), choices: strings.optional() }),
]);

export const NativeSettingDescriptor = z.object({
  label: z.string(),
  choices: z.enum(["models", "outputStyles", "effort", "serviceTiers"]).optional(),
  values: strings.optional(),
  rules: z.boolean().optional(),
  modelScoped: z.boolean().optional(),
  readOnlyInUser: z.boolean().optional(),
  valueLabelPrefix: z.string().optional(),
});
export type NativeSettingDescriptor = z.infer<typeof NativeSettingDescriptor>;

export const HarnessPresentation = z.object({
  defaultPermission: PermissionMode,
  customPermissionEditor: CustomPermissionEditor.optional(),
  permissionIcons: z.record(z.string(), z.enum(["settings", "lock", "edit", "shield", "unrestricted"])).optional(),
  inheritedPermissionLabel: z.object({ mode: PermissionMode, label: z.string() }).optional(),
  planPermission: PermissionMode.optional(),
  modelPermissionUnavailable: z.string().optional(),
  teamPermissions: z.record(PermissionMode, TeamPermission).optional(),
  readDraftPermission: z.boolean().optional(),
  probeDraftModel: z.boolean().optional(),
  sandbox: z.object({ messages: z.record(WindowsSandboxReadiness, z.string()), exemptMode: PermissionMode }).optional(),
  fastMode: z.object({ label: z.string(), standard: z.string(), cooldown: z.string(), unavailable: z.string(), reasons: messages }).optional(),
  ultracode: z.object({ label: z.string(), title: z.string() }).optional(),
  reviewEffort: z.object({ default: ReviewEffort, options: z.array(z.object({ id: ReviewEffort, label: z.string() })) }).optional(),
  reasoningSummary: z.object({ default: ReasoningSummaryLevel.unwrap(),
    options: z.array(z.object({ id: ReasoningSummaryLevel.unwrap(), label: z.string() })) }).optional(),
  sideAlias: z.string().optional(),
  compact: z.object({ commandName: z.string().optional(), beforeSession: z.boolean().optional(), instructionsLabel: z.string().optional(), instructionsError: z.string().optional() }).optional(),
  goal: z.object({
    editLabel: z.string(), saveLabel: z.string(),
    requiresModel: z.boolean().optional(), pause: z.string().optional(), budget: z.boolean().optional(),
    validation: z.object({ clearWords: strings, clearMessage: z.string(), maxLength: z.number().int(), tooLong: z.string() }).optional(),
  }).optional(),
  input: z.object({
    structuredCommands: z.boolean().optional(), savedPromptPrefix: z.string().optional(), prependPlan: z.boolean().optional(), restoreFileMentions: z.boolean().optional(),
    documents: z.object({
      maxBytes: z.number().int(), maxPages: z.number().int(), tooLarge: z.string(), tooManyPages: z.string(),
      unknownPreviousPages: z.string(), unknownPages: z.string(),
    }).optional(),
  }).optional(),
  configurationCommands: z.array(z.object({
    name: z.string(), section: z.enum(["hooks", "mcp", "apps", "instructions", "plugins", "presets"]), description: z.string(), argument: z.string().optional(),
  })).optional(),
  launchFields: z.array(launchField).optional(),
  agentFile: z.object({ placeholder: z.string(), template: z.string() }).optional(),
  hookSettings: z.object({ kindLabels: messages.optional(), lockEventAndMatcher: z.boolean().optional(), scopeHelp: messages.optional() }).optional(),
  mcp: z.object({
    transports: z.array(z.enum(["http", "sse", "stdio"])), resourcesUnavailable: z.string().optional(), webScope: z.string().optional(),
  }).optional(),
  activeWorkStatuses: messages.optional(),
  linkedPrLabel: z.string().optional(),
  autoTitleHelp: z.string().optional(),
});
export type HarnessPresentation = z.infer<typeof HarnessPresentation>;

export const HarnessCapabilities = z.strictObject({
  toolImages: z.enum(["supported", "model", "none"]).optional(),
  ...SessionAvailability.shape,
  dynamicConfiguration: z.boolean(),
  presentation: HarnessPresentation,
  steer: z.boolean(),
  fork: z.boolean(),
  rewindConversation: z.boolean(),
  rewindFiles: z.boolean(),
  compact: z.boolean(),
  compactInstructions: z.boolean(),
  rewindStopsAtCompaction: z.boolean(),
  workspaceFolders: z.boolean(),
  teamSuggestions: z.boolean(),
  planMode: z.boolean(),
  instructionFiles: z.boolean(),
  updates: z.boolean(),
  projectMemory: z.boolean(),
  threadMemory: z.boolean(),
  planActions: z.boolean(),
  forkChild: z.boolean(),
  contextBreakdown: z.boolean(),
  editAgentFiles: z.boolean(),
  userExtensionPreferences: z.boolean(),
  resumeInTerminal: z.boolean(),
  extensions: z.boolean(),
  recap: z.boolean(),
  terretTools: z.boolean().optional(),
  sideQuestion: z.boolean(),
  plainTextExport: z.boolean(),
  mcpResourceCatalog: z.boolean(),
  webConnectors: z.boolean(),
  presets: z.boolean(),
  guardianRetry: z.boolean(),
  pluginUpdatesRequireSource: z.boolean(),
}).partial();
