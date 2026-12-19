import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import type { OpenCodeEvent, SessionInfo, ShellInfo } from "@opencode/client";
import { joinInstructions, redactToolTokens, activeStatus, BusyError, EventChannel, StatusEvents, type DispatchOptions, type HarnessEvent, type HarnessSession,
  type SessionConfig, type SteerOptions } from "@terret/harness-api";
import type { ForkPoint, HarnessCatalog, NativeActiveWork, RequestResponse, SessionSettings, SessionSettingsPatch, TurnOutcome, UserInput } from "@terret/protocol";
import { catalog, effortFor, modelRef, permissions, selectedAgent, settings } from "./catalog.ts";
import { checkSteer, steerId, steerVersion } from "./steer.ts";
import { Turn } from "./events.ts";
import { fork, history, messages, rewind } from "./history.ts";
import { Requests } from "./requests.ts";
import { UsageTracker } from "./usage.ts";
import { Children } from "./children.ts";
import type { Server } from "./server-process.ts";

function prompt(input: UserInput) {
  const text = input.flatMap(p => p.type === "text" ? [p.text] : []).join("\n");
  const files = input.flatMap(p => p.type === "image" || p.type === "document" || p.type === "file"
    ? [{ uri: pathToFileURL(p.path).href, name: p.name }] : []);
  const skills = input.flatMap(p => p.type === "skill" ? [{ id: p.path ?? p.name }] : []);
  return { text, files, skills };
}

export class OpenCodeSession implements HarnessSession {
  readonly harness = "opencode";
  private readonly channel = new EventChannel<HarnessEvent>();
  private readonly emit = (event: HarnessEvent) => this.channel.push(redactToolTokens(this.config, event));
  private readonly status = new StatusEvents(this.emit);
  private readonly usage = new UsageTracker();
  private readonly children = new Children(this.emit);
  private readonly shells = new Map<string, NativeActiveWork>();
  readonly tasks = { list: () => [...this.shells.values()] };
  private readonly requests = new Requests(event => {
    this.emit(event);
    this.status.set(activeStatus(this.requests.waiting, !!this.active));
  });
  private readonly launch: (config: SessionConfig) => Promise<Server>;
  private config: SessionConfig;
  private server!: Server;
  private selected!: SessionSettings;
  private choices!: HarnessCatalog;
  private sessionID!: string;
  private active?: Turn;
  private dispatching?: Promise<unknown>;
  private commandStarted?: () => void;
  private closed = false;
  private instructions?: string;

  constructor(config: SessionConfig, launch: (config: SessionConfig) => Promise<Server>) {
    this.config = config;
    this.launch = launch;
  }

  get steerReceipts() { return this.server.version === steerVersion; }
  get needsRestart() { return this.server.signal.aborted; }
  private get api() { return this.server.api; }
  private get ref() { return { sessionID: this.sessionID }; }
  events() { return this.channel; }
  handle() { return { harness: this.harness, nativeId: this.sessionID, cwd: this.config.cwd }; }
  settings() { return this.selected; }
  async catalog() { return this.choices; }

  async connect(nativeId?: string) {
    const config = this.config;
    const server = await this.launch(config);
    this.server = server;
    try {
      const { api } = server;
      this.choices = await catalog(api, config.cwd, this.usage.limits);
      const agent = selectedAgent(this.choices, config.options?.adapterOptions?.agent);
      // Without a model, session creation can pick a different provider from the catalog default.
      const choice = config.model ?? (nativeId ? undefined : this.choices.configuredModel);
      const model = choice || config.effort ? modelRef(this.choices, choice ?? null, config.effort ?? null) : undefined;
      const rules = permissions(config.mode, config);
      const info = nativeId ? await api.session.get({ sessionID: nativeId }) : await api.session.create({
        location: { directory: config.cwd }, permissions: rules, agent, model, metadata: { terret: true },
      });
      this.sessionID = info.id;
      this.usage.resume(info);
      if (info.revert) throw new Error("Resolve the staged revert in OpenCode before resuming.");
      this.selected = settings(info, config.mode);
      if (nativeId) {
        await api.session.update({ ...this.ref, permissions: rules });
        await this.updateSettings({ ...(model && { model: config.model, effort: config.effort }), ...(agent && { adapterOptions: { agent } }) });
      }
      for (const tool of config.toolServers ?? []) {
        if (tool.kind !== "http") throw new Error("OpenCode requires HTTP tools.");
        try {
          await api.experimental.mcp.add({ server: tool.name, location: { directory: config.cwd },
            config: { type: "remote", url: tool.url, headers: { Authorization: "Bearer " + tool.token }, oauth: false } });
        } catch {
          throw new Error("OpenCode could not register the Terret tools.");
        }
      }
      this.instructions = undefined;
      await this.writeInstructions();
      await this.listen(server);
      if (nativeId) await this.restoreShells();
      if (this.closed) throw new Error("OpenCode session closed.");
      this.emit({ type: "session.ready", nativeId: info.id, settings: this.selected, cwd: config.cwd });
      this.emit({ type: "catalog.updated", catalog: this.choices });
      this.status.set("idle");
      return this;
    } catch (error) {
      await server.close();
      throw error;
    }
  }

  private async writeInstructions() {
    const { instructions, teamInstructions, soloInstructions } = this.config;
    const value = joinInstructions(instructions, ...teamInstructions ?? [], soloInstructions?.());
    if (this.instructions === value) return;
    const entries = this.api.experimental.session.instructions.entry;
    const key = "terret";
    if (value) await entries.put({ ...this.ref, key, value });
    else if ((await entries.list(this.ref)).some(e => e.key === key)) await entries.remove({ ...this.ref, key });
    this.instructions = value;
  }

  private async listen(server: Server) {
    const iterator = server.api.event.subscribe({ signal: server.signal })[Symbol.asyncIterator]();
    const timer = new AbortController();
    try {
      const first = await Promise.race([iterator.next(), sleep(10000, undefined, { signal: timer.signal })]);
      if (!first || first.done || first.value.type !== "server.connected") throw new Error("OpenCode event subscription failed.");
    } finally {
      timer.abort();
    }
    void this.consume(server, iterator);
  }

  private async consume(server: Server, iterator: AsyncIterator<OpenCodeEvent>) {
    try {
      for (;;) {
        const event = await iterator.next();
        if (event.done) break;
        if (event.value.type === "session.execution.started" && event.value.data.sessionID === this.sessionID)
          this.commandStarted?.();
        await this.dispatching?.catch(() => {});
        if (server !== this.server || this.closed) return;
        await this.receive(event.value);
      }
    } catch {
      // The event stream is volatile. Reconcile against native state after resubscribing.
    }
    if (server !== this.server || this.closed) return;
    if (!server.signal.aborted) {
      try {
        await sleep(150);
        await this.listen(server);
        await this.restoreShells();
        await this.reconcile();
        return;
      } catch {
        await server.close();
      }
    }
    this.finish("failed", "OpenCode disconnected.", "exit");
  }

  private shell(info: ShellInfo) {
    const owner = info.metadata.sessionID;
    if (info.status === "running" && (owner === this.sessionID || this.children.has(owner)))
      this.shells.set(info.id, { nativeId: info.id, kind: "terminal", title: info.command, cwd: info.cwd,
        ownerId: owner, status: "Running", working: true });
  }

  private async restoreShells() {
    const { data } = await this.api.shell.list({ location: { directory: this.config.cwd } });
    this.shells.clear();
    for (const shell of data) this.shell(shell);
  }

  private async receive(event: OpenCodeEvent) {
    if (event.type === "shell.created") return this.shell(event.data.info);
    if (event.type === "shell.exited" || event.type === "shell.deleted") {
      this.shells.delete(event.data.id);
      return;
    }
    if (event.type === "form.created") {
      const form = event.data.form;
      if (form.sessionID === this.sessionID && this.active) {
        if (form.fields.some(f => f.type === "external")) await this.api.session.form.cancel({ ...this.ref, formID: form.id });
        else this.requests.open(form, this.active);
      }
      return;
    }
    if (event.type === "agent.updated" || event.type === "command.updated" || event.type === "model.updated") {
      this.choices = await catalog(this.api, this.config.cwd, this.usage.limits);
      this.emit({ type: "catalog.updated", catalog: this.choices });
      return;
    }
    if (!("data" in event) || !event.data || typeof event.data !== "object" ||
        !("sessionID" in event.data)) return;
    if (event.data.sessionID !== this.sessionID) {
      if (this.children.has(event.data.sessionID)) {
        if (event.type === "permission.asked" && this.active) this.requests.open(event.data, this.active);
        else if (event.type === "permission.replied") this.requests.resolve(event.data.requestID);
        else await this.children.receive(this.api, event);
      }
      return;
    }
    if (event.type === "session.tool.progress" || event.type === "session.tool.success") {
      const { assistantMessageID, id, metadata } = event.data;
      const item = this.active?.items.get(assistantMessageID + ":tool:" + id);
      if (item?.kind === "tool" && item.tool === "subagent" && typeof metadata?.sessionID === "string")
        await this.children.link(this.api, this.sessionID, item, metadata.sessionID);
    }
    switch (event.type) {
      case "session.agent.selected":
        this.selected = { ...this.selected, adapterOptions: { agent: event.data.agent } };
        this.emit({ type: "settings.updated", settings: this.selected });
        break;
      case "session.model.selected": {
        const { providerID, id } = event.data.model;
        this.selected = { ...this.selected, model: providerID + "/" + id, effort: effortFor(event.data.model) };
        this.emit({ type: "settings.updated", settings: this.selected });
        break;
      }
      case "session.renamed": this.emit({ type: "title.updated", title: event.data.title }); break;
      case "session.step.started":
      case "session.step.ended":
      case "session.step.failed":
      case "session.usage.updated": {
        const report = this.usage.observe(event, this.active?.id);
        if (report) this.emit({ type: "usage.updated", ...report });
        break;
      }
      case "permission.asked": if (this.active) this.requests.open(event.data, this.active); break;
      case "permission.replied": this.requests.resolve(event.data.requestID); break;
      case "form.replied":
      case "form.cancelled": this.requests.resolve(event.data.id); break;
      case "session.execution.failed": this.finish("failed", event.data.error.message); break;
      case "session.execution.succeeded": this.finish("completed"); break;
      case "session.execution.interrupted": this.finish("interrupted"); break;
      default: this.active?.consume(event);
    }
  }

  private async reconcile() {
    const turn = this.active;
    if (!turn) return;
    const [info, approvals, forms] = await Promise.all([this.api.session.get(this.ref), this.api.permission.list(this.ref),
      this.api.session.form.list(this.ref)]);
    const snapshot = history(await messages(this.api, info));
    if (this.active !== turn) return;
    for (const item of snapshot.items) if (item.turnId === turn.id && item.kind !== "user_message") turn.publish(item);
    this.requests.reconcile([...approvals, ...forms], turn);
    const completion = snapshot.turnCompletions?.[turn.id];
    if (completion) this.finish(completion.outcome);
  }

  private finish(outcome: TurnOutcome, error: string | null = null, failure?: "exit") {
    const turn = this.active;
    if (!turn) return;
    for (const pending of turn.pending.values()) pending.confirm?.("unknown");
    this.active = undefined;
    this.requests.reconcile([]);
    for (const item of turn.items.values()) if (item.status === "in_progress")
      turn.publish({ ...item, status: outcome, completedAt: Date.now() });
    this.emit({ type: "turn.completed", turnId: turn.id, error, outcome, failure,
      durationMs: Date.now() - turn.startedAt, ...turn.ledger.fields() });
    this.status.set("idle");
  }

  private async dispatch(input: UserInput, options: DispatchOptions) {
    if (this.closed) throw new Error("OpenCode session closed.");
    if (this.needsRestart) {
      if (!this.config.onRestart) throw new Error("Resume the OpenCode session.");
      this.config = await this.config.onRestart(this.sessionID);
      await this.connect(this.sessionID);
    }
    if (options.expectedNativeId && options.expectedNativeId !== this.sessionID) throw new Error("OpenCode session changed.");
    await this.writeInstructions();
    this.usage.begin();
    const id = "msg_terret_" + randomUUID();
    const parts = prompt(input);
    const slash = /^\/([^\s]+)\s*([\s\S]*)$/.exec(parts.text);
    const command = this.config.role !== "teamMember" && options.origin !== "fabric" && input[0]?.type === "text" && !input[0].literalSlash && slash &&
      this.choices.commands.find(c => c.name === slash[1]);
    if (options.beforeDispatch) (await options.beforeDispatch())();
    if (command && slash) {
      // Native commands have no inbox receipt and may wait on an interactive approval.
      const started = new Promise<void>(resolve => { this.commandStarted = resolve; });
      try {
        const reply = this.api.session.command({ ...this.ref, ...parts, name: command.name, text: slash[2]! });
        const finished = await Promise.race([reply.then(() => true), started.then(() => false)]);
        if (finished) {
          this.active = new Turn(id, this.emit);
          this.active.accept(id, input, options);
          this.finish("completed");
          return { turnId: id };
        }
      } finally {
        this.commandStarted = undefined;
      }
    } else {
      const receipt = input.length
        ? await this.api.session.prompt({ ...this.ref, ...parts, id, metadata: { terretDispatch: options.clientMessageId ?? null } })
        : await this.api.session.compact({ ...this.ref, id });
      if (receipt.id !== id || receipt.sessionID !== this.sessionID) throw new Error("OpenCode returned an unrelated receipt.");
    }
    this.active = new Turn(id, this.emit);
    this.active.accept(id, input, options);
    this.status.set("working");
    return { turnId: id };
  }

  async send(input: UserInput, options: DispatchOptions = {}) {
    if (this.active || this.dispatching) throw new BusyError();
    const sent = this.dispatch(input, options);
    this.dispatching = sent;
    try { return await sent; } finally { this.dispatching = undefined; }
  }

  async compact(options: DispatchOptions = {}) { await this.send([], options); }

  async steer(input: UserInput, options: SteerOptions = {}) {
    const turn = this.active;
    if (!turn || options.expectedTurnId && options.expectedTurnId !== turn.id) throw new BusyError();
    const dispatch = options.origin === "fabric" ? options.clientMessageId : undefined;
    if (dispatch && !this.steerReceipts) throw new BusyError();
    const id = dispatch ? steerId(dispatch) : "msg_terret_" + randomUUID();
    if (options.beforeDispatch) (await options.beforeDispatch())();
    if (turn !== this.active) throw new BusyError();
    if (dispatch) {
      const session = this.sessionID;
      const signal = new Promise<"delivered" | "cancelled" | "unknown">(confirm => {
        turn.pending.set(id, { input, options, confirm });
      });
      const timer = new AbortController();
      try {
        const response = this.api.session.prompt({ ...this.ref, id, ...prompt(input), delivery: "steer",
          metadata: { terretSteer: true, terretDispatch: dispatch } });
        // A prompt receipt alone never confirms the intended execution. Events can arrive first.
        const outcome = await Promise.race([signal, response.then(() => signal, () => "unknown"),
          sleep(10_000, "unknown", { signal: timer.signal })]);
        if (outcome === "cancelled") throw new BusyError();
        const evidence = await checkSteer(this.api, session, dispatch, turn.id);
        if (evidence !== "delivered") throw new Error("Could not confirm delivery to the intended turn.");
        if (this.active === turn) turn.accept(id, input, options);
        return id;
      } finally {
        timer.abort();
        turn.pending.delete(id);
      }
    }
    turn.pending.set(id, { input, options });
    try {
      const receipt = await this.api.session.prompt({ ...this.ref, id, ...prompt(input), delivery: "steer",
        metadata: { terretSteer: true, terretDispatch: options.clientMessageId ?? null } });
      if (receipt.id !== id || receipt.sessionID !== this.sessionID) throw new Error("Missing OpenCode steer receipt.");
      return receipt.id;
    } catch (error) {
      turn.pending.delete(id);
      throw error;
    }
  }

  async interrupt(_byUser?: boolean, expected?: string, acknowledged?: () => void) {
    await this.dispatching?.catch(() => {});
    const turn = this.active;
    if (!turn || expected && turn.id !== expected) return;
    const { interrupted } = await this.api.session.interrupt(this.ref);
    if (interrupted) acknowledged?.();
    const pending = await this.api.session.inbox.list(this.ref);
    for (const { id } of pending) {
      if (id === turn.id || turn.pending.has(id)) await this.api.session.inbox.cancel({ ...this.ref, inboxID: id });
    }
    return { stillQueued: [] };
  }

  respond(id: string, response: RequestResponse) { return this.requests.respond(this.api, id, response); }

  async updateSettings(patch: SessionSettingsPatch) {
    const agent = selectedAgent(this.choices, patch.adapterOptions?.agent);
    if (patch.planMode) throw new Error("Select a native primary agent instead.");
    if (patch.mode && patch.mode !== this.selected.mode) {
      await this.api.session.update({ ...this.ref, permissions: permissions(patch.mode, this.config) });
      this.selected = { ...this.selected, mode: patch.mode };
    }
    if (agent && agent !== this.selected.adapterOptions?.agent) {
      await this.api.session.switchAgent({ ...this.ref, agent });
      this.selected = { ...this.selected, adapterOptions: { agent } };
    }
    if (patch.model !== undefined || patch.effort !== undefined) {
      const choice = patch.model === undefined ? this.selected.model : patch.model;
      const effort = patch.effort === undefined ? choice === this.selected.model ? this.selected.effort : null : patch.effort;
      const model = modelRef(this.choices, choice, effort);
      await this.api.session.switchModel({ ...this.ref, model });
      this.selected = { ...this.selected, model: choice, effort };
    }
    this.emit({ type: "settings.updated", settings: this.selected });
    return this.selected;
  }

  private info(): Promise<SessionInfo> {
    if (this.active || this.dispatching) throw new BusyError();
    return this.api.session.get(this.ref);
  }

  async fork(point?: ForkPoint) { return fork(this.api, await this.info(), point); }
  async rewind(turnId: string) { await rewind(this.api, await this.info(), turnId); }

  async close() {
    this.closed = true;
    await this.server.close();
    this.channel.close();
  }
}
