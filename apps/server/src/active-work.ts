import * as sessionChildren from "./session-children.ts";
import * as sessionOpsProjects from "./projects.ts";
import * as sessionOpsInput from "./session-input.ts";
import { createHash, randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { jobChanged, type Harness } from "@terret/harness-api";
import { trustedFile } from "@terret/platform";
import { ErrorCode, RpcError, type ActiveWork as Row, type ResultOf } from "@terret/protocol";
import type { ComposerShell } from "./composer-shell.ts";
import type { Router } from "./router.ts";
import type { SessionCore } from "./session-core.ts";
import type { TerminalManager } from "./terminals.ts";

type Entry = {
  row: Row;
  fromNative?: boolean;
  attach?(clientId: string): Promise<ResultOf<"activeWork.attach">>;
  logs?(): string | Promise<string>;
  stop?(): void | Promise<void>;
};

const key = (harness: string | undefined, nativeId: string, ownerId?: string) => JSON.stringify([harness ?? "terret", ownerId ?? null, nativeId]);
const terminalKey = ({ id, selection }: Row) => "active:" + createHash("sha256").update(JSON.stringify([id, selection])).digest("hex");
const selectionOf = (...parts: (string | number | null | undefined)[]) => JSON.stringify(parts);

/** Each action retains the owner of the ID so a sibling task or app-server is never addressed by accident. */
export class ActiveWork {
  private inventory?: Promise<Map<string, Entry>>;
  private lastNative?: Map<string, Entry>;
  private listedAt = -Infinity;
  private readonly sessions: SessionCore;
  private readonly terminals: TerminalManager;
  private readonly shell: ComposerShell;
  private readonly adapters: readonly Harness[];

  constructor(sessions: SessionCore, terminals: TerminalManager, shell: ComposerShell, adapters: readonly Harness[]) {
    this.sessions = sessions;
    this.terminals = terminals;
    this.shell = shell;
    this.adapters = adapters;
  }

  register(router: Router) {
    router.handle("activeWork.list", async () => [...(await this.list()).values()].map(({ row }) => row)
      .sort((a, b) => Number(b.working) - Number(a.working) || a.title.localeCompare(b.title) || a.id.localeCompare(b.id)))
      .handle("activeWork.attach", async (ref, ctx) => {
        const { attach } = await this.get(ref);
        if (!attach) throw new RpcError(ErrorCode.Conflict, "Attach is unavailable for this work.");
        return attach(ctx.clientId);
      })
      .handle("activeWork.logs", async ref => {
        const { logs } = await this.get(ref);
        if (!logs) throw new RpcError(ErrorCode.Conflict, "Logs are unavailable for this work.");
        return { text: stripVTControlCharacters(await logs()).slice(-65_536) };
      })
      .handle("activeWork.stop", async ref => {
        const { stop } = await this.get(ref);
        if (!stop) throw new RpcError(ErrorCode.Conflict, "Stop is unavailable for this work.");
        await stop();
        this.listedAt = -Infinity;
        return { ok: true };
      });
  }

  async stop() { await this.inventory?.catch(() => {}); }

  private async get({ id, selection }: Pick<Row, "id" | "selection">) {
    let entry = (await this.list()).get(id);
    if (entry?.row.selection === selection && entry.fromNative) entry = (await this.list(true)).get(id);
    if (entry?.row.selection !== selection) throw jobChanged();
    return entry;
  }

  async list(refresh = false) {
    if (refresh || Date.now() - this.listedAt > 2000 || !this.lastNative) {
      const pending = this.inventory ??= this.native();
      try {
        this.lastNative = await pending;
        this.listedAt = Date.now();
      } finally { if (this.inventory === pending) this.inventory = undefined; }
    }
    return this.merge(this.lastNative);
  }

  private async native() {
    const cwd = sessionOpsProjects.chatDirectory(this.sessions);
    const needsTrust = sessionOpsProjects.folderTrustCheck(this.sessions);
    const result = new Map<string, Entry>();
    await Promise.all(this.adapters.map(async adapter => {
      let provider, reported;
      try {
        provider = await adapter.activeWork?.();
        if (!provider) return;
        reported = await provider.list(cwd);
      } catch (err) {
        this.sessions.log.warn("could not list native active work", { harness: adapter.id, err: String(err) });
        return;
      }
      await Promise.all(reported.map(async work => {
        const id = key(adapter.id, work.nativeId, work.ownerId);
        const { actionId: _actionId, ...display } = work;
        const row: Row = { ...display, id, harness: adapter.id, selection: selectionOf("native", work.kind, work.actionId ?? work.nativeId) };
        const folder = row.cwd;
        const command = work.attach && await provider.attach?.(work);
        const attach = command && folder && isAbsolute(folder) ? async (clientId: string) => {
          await sessionOpsProjects.requireAddedFolder(this.sessions, folder);
          const launch = await provider.attach?.(work);
          if (!launch || !trustedFile(launch.executable)) throw new Error("The CLI executable is unavailable.");
          const tab = { key: terminalKey(row), cwd: folder, launchId: randomUUID(), cols: 90, rows: 24 };
          const opened = await this.terminals.open(clientId, tab, async () => {
            await sessionOpsProjects.requireAddedFolder(this.sessions, folder);
            return [launch.executable, ...launch.args];
          });
          return { ...tab, terminalId: opened.terminalId, title: work.title };
        } : undefined;
        const logs = work.logs && provider.logs ? () => provider.logs!(work, cwd) : undefined;
        const stop = work.stop && provider.stop ? () => provider.stop!(work, cwd) : undefined;
        result.set(id, { row: { ...row, attach: !!attach, needsTrust: !!attach && await needsTrust(folder!),
          logs: !!logs, stop: !!stop }, fromNative: true, attach, logs, stop });
      }));
    }));
    return result;
  }

  private merge(native: Map<string, Entry>) {
    const result = new Map(native);
    const sessions = this.sessions.listSessions();
    for (const { summary, running, turnId, children, tasks } of this.sessions.activeSessions()) {
      const { id: sessionId, harness, nativeId, cwd, title, status } = summary;
      const id = key(harness, nativeId ?? sessionId);
      const existing = result.get(id);
      if (existing) result.set(id, { ...existing, row: { ...existing.row, sessionId } });
      if (running || children.length || tasks.some(task => task.working)) {
        const logs = running && !!turnId;
        const row: Row = { id, nativeId: nativeId ?? sessionId, sessionId, harness, cwd, title, status, kind: "session",
          selection: selectionOf("chat", sessionId, turnId), working: true, attach: true, logs, stop: !!turnId };
        if (!existing || running) result.set(id, { row, attach: async () => ({ sessionId }),
          logs: logs ? () => activeOutput(this.sessions, sessionId, undefined, turnId) : undefined,
          stop: turnId ? () => sessionOpsInput.interrupt(this.sessions, sessionId, turnId) : undefined });
      }
      for (const task of tasks) {
        const id = key(harness, task.nativeId, task.ownerId ?? nativeId ?? sessionId);
        const { actionId, ...display } = task;
        result.set(id, { row: { ...display, id, harness, sessionId, cwd: task.cwd ?? cwd,
          selection: selectionOf("task", sessionId, actionId ?? task.nativeId) },
          logs: task.logs ? () => nativeTaskOutput(this.sessions, sessionId, task.nativeId, actionId) : undefined,
          stop: task.stop ? () => stopNativeTask(this.sessions, sessionId, task.nativeId, actionId) : undefined });
      }
      for (const child of children) {
        const childHarness = child.subagent?.harness ?? harness;
        const { nativeId: childNativeId, ownerId } = this.sessions.harnesses.get(childHarness)?.childActivity?.(child) ?? { nativeId: child.id };
        const id = key(childHarness, childNativeId, ownerId);
        const stopId = child.stopId, prior = result.get(id);
        result.set(id, {
          row: { ...prior?.row, id, nativeId: childNativeId, ownerId, sessionId, harness: childHarness,
            selection: selectionOf("child", sessionId, child.id, child.runId ?? child.startedAt, child.parentTurnId,
              child.parentItemId, stopId, prior?.row.selection),
            kind: child.subagent ? "subagent" : child.kind === "terminal" ? "terminal" : "task", title: child.title,
            cwd: child.cwd ?? cwd, detail: child.progress, status: "Running", working: true,
            attach: !!child.subagent, logs: true, stop: !!stopId },
          fromNative: prior?.fromNative,
          attach: child.subagent ? async () => ({ sessionId, childId: child.id }) : undefined,
          logs: (prior?.fromNative ? undefined : prior?.logs) ?? (() => activeOutput(this.sessions, sessionId, child.id)),
          stop: stopId ? () => sessionChildren.stopChild(this.sessions, sessionId, child.id, stopId) : undefined,
        });
      }
    }
    for (const { summary, turnId, pending, working, reset } of activeDelegates(this.sessions)) {
      const { id: sessionId, harness, nativeId, title, cwd, status } = summary;
      const id = key(harness, nativeId ?? sessionId);
      const parent = sessions.find(session => session.id === summary.delegatedBy);
      const row: Row = { id, nativeId: nativeId ?? sessionId, sessionId, harness, cwd, title, kind: "subagent",
        detail: parent?.title,
        status: reset !== 0 ? reset ? `Rate limited until ${new Date(reset).toLocaleString()}` : "Rate limited"
          : summary.limitResumeAt !== null ? "Waiting to resume" : status,
        selection: selectionOf("delegate", sessionId, turnId, ...pending), working, attach: true, logs: !!turnId, stop: working };
      result.set(id, { row, attach: async () => ({ sessionId }), logs: turnId ? () => activeOutput(this.sessions, sessionId, undefined, turnId) : undefined,
        stop: working ? () => sessionOpsInput.interrupt(this.sessions, sessionId, turnId ?? undefined) : undefined });
    }
    for (const tab of this.terminals.active()) {
      const conversation = tab.launch?.purpose === "conversation" ? tab.launch : undefined;
      const session = conversation && sessions.find(session => session.id === conversation.owner.sessionId);
      const id = conversation && session ? key(session.harness, conversation.nativeId)
        : [...native.values()].find(entry => terminalKey(entry.row) === tab.key)?.row.id ?? key(undefined, tab.terminalId);
      const prior = result.get(id);
      const row: Row = prior?.row ?? { id, nativeId: conversation?.nativeId ?? tab.terminalId, cwd: tab.cwd,
        title: session?.title ?? tab.title, harness: session?.harness, sessionId: session?.id,
        status: "Running", kind: session ? "session" : "terminal", working: true, selection: tab.terminalId };
      result.set(id, {
        row: { ...row, selection: selectionOf("terminal", tab.terminalId, prior?.row.selection),
          attach: true, needsTrust: false, logs: true, stop: prior ? prior.row.stop : true },
        fromNative: prior?.fromNative,
        attach: async () => ({ terminalId: tab.terminalId, key: tab.key, cwd: tab.cwd, title: row.title, launchId: tab.launchId }),
        logs: prior?.logs ?? (() => this.terminals.output(tab.terminalId)),
        stop: prior ? prior.stop : () => this.terminals.close(tab.terminalId),
      });
    }
    for (const { id, sessionId, cwd, command } of this.shell.running()) {
      const row: Row = { id: key(undefined, id), nativeId: id, sessionId, cwd, title: command, kind: "terminal",
        status: "Running", working: true, selection: id, logs: true, stop: true };
      result.set(row.id, { row,
        logs: () => this.shell.output(sessionId, id), stop: () => this.shell.stop(sessionId, id) });
    }
    return result;
  }
}

export async function stopNativeTask(core: Pick<SessionCore, "entry">, sessionId: string, nativeId: string, actionId?: string) {
  const live = core.entry(sessionId).live;
  if (!live?.tasks?.stop || live.needsRestart) throw new Error("This task is unavailable.");
  await live.tasks?.stop(nativeId, actionId);
}

export function nativeTaskOutput(core: Pick<SessionCore, "entry">, sessionId: string, nativeId: string, actionId?: string) {
  const live = core.entry(sessionId).live;
  if (!live?.tasks?.output || live.needsRestart) throw new Error("Logs are unavailable for this task.");
  return live.tasks?.output(nativeId, actionId);
}

export function activeOutput(core: Pick<SessionCore, "entry" | "view">, sessionId: string, childId?: string, turnId?: string | null) {
  const view = core.view(core.entry(sessionId));
  const child = childId && view.children.find(candidate => candidate.id === childId);
  const items = child
    ? [...view.items.filter(item => item.id === child.parentItemId), ...child.items]
    : view.items.filter(item => item.turnId === (turnId === undefined ? view.activeTurnId : turnId));
  return items.map(item => "output" in item ? item.output : item.kind === "assistant_message" ? item.text : null)
    .filter(Boolean).join("\n\n").slice(-65_536);
}

export function activeDelegates(core: SessionCore) {
  return core.repos.delegation.all().flatMap(row => {
    const entry = core.entries.get(row.id);
    if (!entry || entry.summary.archived) return [];
    const working = core.delegation.running(row);
    const { rateLimitResetAt: reset, limitResumeAt } = entry.summary;
    if (!working && reset === 0 && limitResumeAt === null) return [];
    const turnId = core.view(entry).activeTurnId;
    const pending = core.repos.queue.queuedItems(row.id).filter(item => item.delegated).map(item => item.id);
    return [{ summary: core.publicSummary(entry), turnId, pending, working, reset }];
  });
}
