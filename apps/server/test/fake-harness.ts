import { ClaudeHarness } from "../../../packages/harness-claude/src/harness.ts";
import { CodexHarness } from "../../../packages/harness-codex/src/harness.ts";
import { claudeLayers } from "../../../packages/harness-claude/src/settings-files.ts";
import { updateEffortState } from "../../../packages/harness-codex/src/effort.ts";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { EventChannel, type Harness, type HarnessSession, type NativeHistory, type NativeSessionLookup, type NativeSessionQuery, type PersistenceHandle, type SessionConfig } from "@terret/harness-api";
import { CLAUDE_MODES } from "../../../packages/harness-claude/src/modes.ts";
import { CODEX_MODES } from "../../../packages/harness-codex/src/modes.ts";
import { ModelOption, validateMcpResponse, type HarnessCatalog, type PendingRequest } from "@terret/protocol";
import type { Item, NativeSessionRef, RequestResponse, SessionEvent, SessionSettings, UserInput, UserInputOptions } from "@terret/protocol";
import { vi } from "vitest";

// ── A scripted harness ────────────────────────────────────────────────

export class FakeSession implements HarnessSession {
  readonly harness = "fake";
  readonly channel = new EventChannel<SessionEvent>();
  readonly sent: UserInput[] = [];
  readonly responses: { id: string; response: RequestResponse }[] = [];
  private readonly pending = new Map<string, PendingRequest>();
  closed = false;
  private turn = 0;
  private settingsValue: SessionSettings;
  readonly nativeId: string;
  readonly cwd: string;
  private readonly extraRoots: string[];

  constructor(nativeId: string, config: SessionConfig) {
    const push = this.channel.push.bind(this.channel);
    this.channel.push = event => {
      if (event.type === "request.opened") this.pending.set(event.request.id, event.request);
      else if (event.type === "request.resolved") this.pending.delete(event.requestId);
      return push(event);
    };
    this.nativeId = nativeId;
    this.cwd = config.cwd;
    this.extraRoots = config.folders?.extraRoots ?? [];
    this.settingsValue = { model: config.model ?? "fake-1", effort: config.effort ?? null, mode: config.mode, planMode: config.planMode ?? false };
    if (config.folders) this.settingsValue.extraRoots = config.folders.extraRoots;
    if (config.transcriptCwd) this.settingsValue.transcriptCwd = config.transcriptCwd;
    if (config.options?.launch) this.settingsValue.launch = config.options?.launch;
    if (config.options?.adapterOptions) this.settingsValue.adapterOptions = { ...config.options.adapterOptions };
    queueMicrotask(() => {
      this.channel.push({ type: "session.ready", nativeId, settings: this.settingsValue, cwd: config.cwd });
      this.channel.push({ type: "session.status", status: "idle" });
    });
  }
  events() {
    return this.channel;
  }
  handle(): PersistenceHandle {
    return { harness: "fake", nativeId: this.nativeId, cwd: this.cwd };
  }
  async readWorkspace() { return { cwd: this.cwd, extraRoots: this.extraRoots, reportedRoots: this.extraRoots.map(path => ({ path, source: "fake", sessionGrant: true as const })) }; }
  settings() {
    return this.settingsValue;
  }
  /** Echoes the text back as an assistant message; "ask" opens an approval first. */
  async send(input: UserInput, options?: UserInputOptions) {
    this.sent.push(input);
    const turnId = `t${++this.turn}`;
    const first = input[0];
    const prompt = first?.type === "text" && first.text.startsWith("[Team context]\n") && input.length > 1 ? input[1] : first;
    const text = prompt?.type === "text" ? prompt.text : "";
    if (text.startsWith("write ")) writeFileSync(join(this.cwd, "out.txt"), text.slice(6) + "\n");
    const push = (e: SessionEvent) => this.channel.push(e);
    const dispatchId = options?.clientMessageId;
    const binding = dispatchId ? { dispatchId, kind: options?.origin, echoed: [dispatchId] } : {};
    push({ type: "turn.started", turnId, ...binding });
    push({ type: "session.status", status: "working" });
    push({ type: "item.completed", item: { id: dispatchId ?? `${turnId}-u`, turnId, kind: "user_message", status: "completed", startedAt: 1, completedAt: 1, input } });
    if (text === "hang") {
      push({ type: "item.started", item: { id: `${turnId}-a`, turnId, kind: "assistant_message", status: "in_progress", startedAt: 1, completedAt: null, text: "" } });
      return { turnId };
    }
    if (text === "ask") {
      push({ type: "request.opened", request: { id: "r1", turnId, itemId: null, reason: null, defaultToNo: false, kind: "command", command: "rm -rf build", cwd: null, choices: [{ id: "allow", label: "Allow once" }, { id: "deny", label: "Deny" }] } });
      push({ type: "session.status", status: "awaiting-input" });
      return { turnId };
    }
    this.reply(turnId, `echo: ${text}`, binding);
    return { turnId };
  }
  reply(turnId: string, text: string, binding: Pick<Extract<SessionEvent, { type: "turn.started" }>, "dispatchId" | "kind" | "echoed"> = {}) {
    const push = (e: SessionEvent) => this.channel.push(e);
    push({ type: "item.started", item: { id: `${turnId}-a`, turnId, kind: "assistant_message", status: "in_progress", startedAt: 1, completedAt: null, text: "" } });
    push({ type: "item.delta", itemId: `${turnId}-a`, field: "text", delta: text });
    push({ type: "item.completed", item: { id: `${turnId}-a`, turnId, kind: "assistant_message", status: "completed", startedAt: 1, completedAt: 2, text } });
    push({ type: "turn.completed", turnId, outcome: "completed", error: null, durationMs: 5, ...binding });
    push({ type: "session.status", status: "idle" });
  }
  async interrupt() {}
  async respond(id: string, response: RequestResponse): ReturnType<HarnessSession["respond"]> {
    const request = this.pending.get(id);
    if (request) validateMcpResponse(request, response);
    this.responses.push({ id, response });
    this.channel.push({ type: "request.resolved", requestId: id });
    this.reply(`t${this.turn}`, response.kind === "decision" ? response.decision : "?");
  }
  async updateSettings(patch: Partial<SessionSettings>) {
    const adapterOptions = { ...this.settingsValue.adapterOptions, ...patch.adapterOptions };
    this.settingsValue = { ...this.settingsValue, ...patch, ...(Object.keys(adapterOptions).length && { adapterOptions }) };
    this.channel.push({ type: "settings.updated", settings: this.settingsValue });
    return this.settingsValue;
  }
  async rewind(_turnId: string) {}
  async reloadOutputStyles() {
    return this.updateSettings({ availableOutputStyles: ["default", "Custom"] });
  }
  async fork(): Promise<PersistenceHandle> {
    return { harness: this.harness, nativeId: `${this.nativeId}-fork`, cwd: join(this.cwd, "fork") };
  }
  async close() {
    this.closed = true;
    this.channel.push({ type: "session.status", status: "closed" });
    this.channel.close();
  }
}

export class FakeHarness implements Harness {
  readonly delegationPolicy?: Harness["delegationPolicy"];
  readonly toolTransport?: Harness["toolTransport"];
  readonly teamContract: NonNullable<Harness["teamContract"]> = { steerReceipts: true };
  readonly mcpOverrides?: Harness["mcpOverrides"];
  readonly launchDefaults?: Harness["launchDefaults"];
  readonly workspaceGrant?: Harness["workspaceGrant"];
  readonly archiveListing?: Harness["archiveListing"];
  readonly defaultModes?: Harness["defaultModes"];
  readonly defaultModeFor?: Harness["defaultModeFor"];
  readonly needsLaunchCatalog?: Harness["needsLaunchCatalog"];
  readonly activeSettingsAuthoritative?: true;
  prepareResume?: Harness["prepareResume"];
  recoverResumeSettings?: Harness["recoverResumeSettings"];
  childActivity?: Harness["childActivity"];
  readonly autoCompactionFollowsTurn?: true;
  readonly leavePlan?: Harness["leavePlan"];
  readonly validatePermission?: Harness["validatePermission"];
  readonly capabilities: Harness["capabilities"];
  readonly instructionFiles?: Harness["instructionFiles"];
  readonly agentFiles?: Harness["agentFiles"];
  readonly configuration: NonNullable<Harness["configuration"]> = { layers: async cwd => this.id === "claude" ? claudeLayers(cwd) : [] };
  readonly extensionReload?: Harness["extensionReload"];
  readonly nativeLocation?: Harness["nativeLocation"];
  readonly defaultPermission: SessionSettings["mode"];
  readonly planPermission?: Harness["planPermission"];
  readonly teamPermissions?: Harness["teamPermissions"];
  readonly goalPolicy?: Harness["goalPolicy"];
  readonly nativeSettings?: Harness["nativeSettings"];
  readonly validateLaunchChoice?: Harness["validateLaunchChoice"];
  readonly sessionOptions: Harness["sessionOptions"];
  readonly includeReasoningInExport?: Harness["includeReasoningInExport"];
  readonly updateDormantEffort?: Harness["updateDormantEffort"];
  readonly id: string;
  readonly archiveOwner?: "native";
  constructor(id = "fake") {
    this.id = id;
    const ctx = { log: () => {} };
    const adapter: Harness | undefined = id === "claude" ? new ClaudeHarness(ctx) : id === "codex" ? new CodexHarness(ctx) : undefined;
    this.delegationPolicy = adapter?.delegationPolicy;
    this.planPermission = adapter?.planPermission;
    this.teamPermissions = adapter?.teamPermissions;
    this.goalPolicy = adapter?.goalPolicy;
    this.nativeSettings = adapter?.nativeSettings;
    this.validateLaunchChoice = adapter?.validateLaunchChoice?.bind(adapter);
    this.instructionFiles = adapter?.instructionFiles;
    this.toolTransport = adapter?.toolTransport;
    this.mcpOverrides = adapter?.mcpOverrides;
    this.workspaceGrant = adapter?.workspaceGrant;
    this.defaultModes = adapter?.defaultModes;
    this.defaultModeFor = adapter?.defaultModeFor?.bind(adapter);
    this.needsLaunchCatalog = adapter?.needsLaunchCatalog?.bind(adapter);
    this.validatePermission = adapter?.validatePermission?.bind(adapter);
    this.capabilities = { steer: false, fork: true, rewindConversation: true, rewindFiles: false, compact: false, planMode: false,
      presentation: adapter?.capabilities.presentation, contextBreakdown: adapter?.capabilities.contextBreakdown, workspaceFolders: adapter?.capabilities.workspaceFolders, teamSuggestions: adapter?.capabilities.teamSuggestions,
      compactInstructions: adapter?.capabilities.compactInstructions, rewindStopsAtCompaction: adapter?.capabilities.rewindStopsAtCompaction,
      planActions: adapter?.capabilities.planActions, threadMemory: adapter?.capabilities.threadMemory };
    if (adapter instanceof ClaudeHarness) {
      this.launchDefaults = adapter.launchDefaults.bind(adapter);
      this.agentFiles = adapter.agentFiles;
      this.configuration.write = adapter.configuration.write;
      this.extensionReload = adapter.extensionReload.bind(adapter);
      this.nativeLocation = { relocateTranscripts: adapter.nativeLocation.relocateTranscripts, relocateFork: adapter.nativeLocation.relocateFork };
      this.archiveListing = adapter.archiveListing;
      this.leavePlan = adapter.leavePlan.bind(adapter);
      this.prepareResume = adapter.prepareResume.bind(adapter);
      this.childActivity = adapter.childActivity.bind(adapter);
    }
    if (adapter instanceof CodexHarness) {
      this.activeSettingsAuthoritative = adapter.activeSettingsAuthoritative;
      this.includeReasoningInExport = adapter.includeReasoningInExport;
      this.recoverResumeSettings = adapter.recoverResumeSettings?.bind(adapter);
      this.childActivity = adapter.childActivity?.bind(adapter);
      this.autoCompactionFollowsTurn = adapter.autoCompactionFollowsTurn;
    }
    this.defaultPermission = id === "claude" ? "default" : "ask";
    this.sessionOptions = adapter?.sessionOptions;
    if (id === "codex") {
      this.archiveOwner = "native";
      this.updateDormantEffort = updateEffortState;
    }
  }
  readonly displayName = "Fake";
  readonly configureCli = vi.fn();
  readonly terminalCommands = { login: [], interactive: [] };
  readonly sessions: FakeSession[] = [];
  resumed: PersistenceHandle[] = [];
  async probe() {
    return { installed: true, version: "1.0", team: { capable: true }, path: null, auth: { state: "signed-in" as const, account: null, detail: null }, error: null };
  }
  async catalog(): Promise<HarnessCatalog> {
    if (this.id !== "claude" && this.id !== "codex") return { models: [], modes: [], defaultMode: "ask", commands: [] };
    const model = ModelOption.parse({ id: "fake-1", label: "Fake model", isDefault: true, supportsFastMode: true,
      serviceTiers: [{ id: "priority", name: "Fast", description: "" }] });
    return { models: [model], modes: this.id === "claude" ? CLAUDE_MODES : CODEX_MODES, defaultMode: "ask" as const, commands: [] };
  }
  async createSession(config: SessionConfig) {
    const s = new FakeSession(`native-${this.sessions.length + 1}`, config);
    this.sessions.push(s);
    return s;
  }
  async resumeSession(handle: PersistenceHandle, config: SessionConfig) {
    this.resumed.push(handle);
    const s = new FakeSession(handle.nativeId, config);
    this.sessions.push(s);
    return s;
  }
  native: NativeSessionRef[] = [];
  linkedFolders = new Map<string, string>();
  private async *listNativeSessions({ cwd, archived = false }: NativeSessionQuery = {}) {
    const list = this.native.filter(n => (archived === "all" || n.archived === archived) && (!cwd || n.cwd === cwd || (n.cwd && this.linkedFolders.get(n.cwd) === cwd)));
    for (let i = 0; i < list.length; i += 2) yield list.slice(i, i + 2);
  }
  readonly history = {
    rename: vi.fn(async (_handle: PersistenceHandle, _title: string) => {}),
    archive: vi.fn(async (_handle: PersistenceHandle, _archived: boolean) => {}),
    delete: vi.fn(async ({ nativeId }: PersistenceHandle) => {
      this.native = this.native.filter(n => n.nativeId !== nativeId);
    }),
    lookup: vi.fn(async (id: string, _signal: AbortSignal): Promise<NativeSessionLookup> => {
      const ref = this.native.find(n => n.nativeId === id);
      return ref ? { state: "present", ref } : { state: "gone" };
    }),
    list: this.listNativeSessions.bind(this),
    read: async (ref: { nativeId: string; cwd: string }): Promise<NativeHistory> => {
      if (!this.native.some(s => s.nativeId === ref.nativeId)) return { items: [] };
      return { items: [
        { id: `${ref.nativeId}-u`, turnId: "n1", kind: "user_message" as const, status: "completed" as const, startedAt: null, completedAt: null, input: [{ type: "text" as const, text: "from the CLI" }] as [{ type: "text"; text: string }] },
        { id: `${ref.nativeId}-a`, turnId: "n1", kind: "assistant_message" as const, status: "completed" as const, startedAt: null, completedAt: null, text: "native reply" },
      ] };
    },
  };
  async dispose() {}
}
