import { cursorPages } from "@terret/harness-api";
import { isAbsolute } from "node:path";
import { jobChanged } from "@terret/harness-api";
import type { NativeActiveWork } from "@terret/protocol";
import { connect, type Connector } from "./connection.ts";
import { listBackgroundTerminals } from "./background-terminals.ts";
import { excludedThread, isSubagent, readThreadMetadata, readThreadTurns } from "./history.ts";
import { type CodexRpc } from "./rpc.ts";
import type { Thread } from "./generated/protocol.ts";

const terminate = "thread/backgroundTerminals/terminate";
const nativeId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const timeout = () => AbortSignal.timeout(5000);

async function loadedThreads(rpc: CodexRpc) {
  const ids = new Set<string>();
  const pages = cursorPages(cursor => rpc.call("thread/loaded/list", { cursor }, timeout()));
  for await (const page of pages) for (const id of page) ids.add(id);
  return [...ids];
}

async function recentTurns(rpc: CodexRpc, thread: Thread, items: boolean) {
  if (thread.historyMode === "legacy") return readThreadTurns(rpc, thread, items);
  const page = await rpc.call("thread/turns/list",
    { threadId: thread.id, sortDirection: "desc", limit: 8, itemsView: items ? "full" : "notLoaded" }, timeout());
  return [...page.data].reverse();
}

/** Query the owning local daemon. A fresh standalone app-server only sees its own processes. */
export class CodexActiveWork {
  private retryAfter = 0;
  private readonly connector: (cwd: string) => Connector | Promise<Connector>;
  private readonly command?: { executable: string; args: string[] };
  constructor(connector: (cwd: string) => Connector | Promise<Connector>, command?: { executable: string; args: string[] }) {
    this.connector = connector;
    this.command = command;
  }

  private async use<T>(cwd: string, read: (rpc: CodexRpc) => Promise<T>) {
    const { rpc } = await connect(await this.connector(cwd), undefined, timeout());
    let closing: Promise<void> | undefined;
    const timer = setTimeout(() => { closing = rpc.close(); }, 12_000).unref();
    try { return await read(rpc); }
    finally { clearTimeout(timer); await (closing ?? rpc.close()); }
  }

  async list(cwd: string): Promise<NativeActiveWork[]> {
    if (Date.now() < this.retryAfter) return [];
    try {
      return await this.use(cwd, async rpc => {
        const ids = await loadedThreads(rpc);
        const rows = await Promise.all(ids.map(async id => {
          const thread = await readThreadMetadata(rpc, id).catch(() => undefined);
          if (!thread || [thread.source, thread.threadSource].some(source => typeof source === "string" && /cloud/i.test(source)) ||
              !isAbsolute(thread.cwd)) return [];
          const terminals = await listBackgroundTerminals(rpc, id).catch(() => []);
          const active = thread.status.type === "active";
          if (!active && !terminals.length) return [];
          const turns = active ? await recentTurns(rpc, thread, false).catch(() => []) : [];
          const status = thread.status.type === "active" ? thread.status.activeFlags.join(", ") || "active" : thread.status.type;
          const actionId = turns.findLast(turn => turn.status === "inProgress")?.id;
          const child = isSubagent(thread);
          const result: NativeActiveWork[] = [{ nativeId: id, kind: child ? "subagent" : "session", cwd: thread.cwd,
            title: thread.name || thread.preview.split(/\r?\n/)[0] || id, working: active, status,
            detail: thread.model ?? undefined,
            attach: !!this.command && !child && !excludedThread(thread) && nativeId.test(id) && thread.canAcceptDirectInput !== false,
            logs: true, stop: !!actionId, actionId }];
          for (const terminal of terminals) {
            const { processId, itemId, command, cwd, cpuPercent, rssKb } = terminal;
            const detail = [typeof cpuPercent === "number" && `${cpuPercent}% CPU`,
              (typeof rssKb === "number" || typeof rssKb === "bigint") && `${rssKb} KB`].filter(Boolean).join(" · ");
            result.push({ kind: "terminal", nativeId: processId, actionId: itemId, ownerId: id, cwd, title: command,
              working: true, status: "Running", detail: detail || undefined, logs: true, stop: true });
          }
          return result;
        }));
        return rows.flat();
      });
    } catch {
      this.retryAfter = Date.now() + 15_000;
      return [];
    }
  }

  attach(work: NativeActiveWork) {
    if (this.command && work.attach && nativeId.test(work.nativeId))
      return { ...this.command, args: [...this.command.args, work.nativeId] };
  }

  logs(work: NativeActiveWork, cwd: string) {
    return this.use(cwd, async rpc => {
      const threadId = work.ownerId ?? work.nativeId;
      const thread = await readThreadMetadata(rpc, threadId);
      if (work.kind === "terminal") {
        const terminal = (await listBackgroundTerminals(rpc, threadId)).find(entry => entry.processId === work.nativeId);
        if (!terminal || terminal.itemId !== work.actionId) throw jobChanged();
        const turns = await readThreadTurns(rpc, thread, true);
        const item = turns.flatMap(turn => turn.items).find(item => item.id === terminal.itemId);
        return (item?.type === "commandExecution" ? item.aggregatedOutput ?? "" : "").slice(-65_536);
      }
      const turns = await recentTurns(rpc, thread, true);
      const selected = work.actionId ? turns.filter(turn => turn.id === work.actionId && turn.status === "inProgress") : turns;
      if (work.actionId && !selected.length) throw jobChanged();
      return selected.flatMap(turn => turn.items.flatMap(item => item.type === "agentMessage" ? [item.text] :
        item.type === "commandExecution" ? [item.aggregatedOutput ?? ""] : [])).filter(Boolean).join("\n\n").slice(-65_536);
    });
  }

  stop(work: NativeActiveWork, cwd: string) {
    return this.use(cwd, async rpc => {
      if (work.kind === "terminal" && work.ownerId) {
        const terminals = await listBackgroundTerminals(rpc, work.ownerId);
        if (!terminals.some(terminal => terminal.processId === work.nativeId && terminal.itemId === work.actionId)) throw jobChanged();
        const result = await rpc.call(terminate, { threadId: work.ownerId, processId: work.nativeId }, timeout());
        if (!result.terminated) throw jobChanged();
      } else if (work.actionId) {
        const thread = await readThreadMetadata(rpc, work.nativeId);
        if (!(await recentTurns(rpc, thread, false)).some(turn => turn.id === work.actionId && turn.status === "inProgress")) throw jobChanged();
        await rpc.call("turn/interrupt", { threadId: work.nativeId, turnId: work.actionId }, timeout());
      }
    });
  }
}
