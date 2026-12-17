import { folderKey, insideFolder, normalizedFolder } from "@terret/platform";
import { tmpdir } from "node:os";
import { isAbsolute, win32 } from "node:path";
import { CHATS_PROJECT_ID, type BrowserConversation, type Project, type ResultOf } from "@terret/protocol";
import { opendir } from "node:fs/promises";

export const CALL_MS = 5_000;
export const FOLDER_MS = 12_000;

/** Late results from uncancellable native reads must never reach the store. */
export async function bounded<T>(parent: AbortSignal | undefined, ms: number, call: (signal: AbortSignal) => Promise<T>): Promise<T> {
  parent?.throwIfAborted();
  const controller = new AbortController();
  const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal;
  const timer = setTimeout(() => controller.abort(new Error("History read timed out")), ms);
  let abort!: () => void;
  const stopped = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  try { return await Promise.race([call(signal), stopped]); }
  finally { clearTimeout(timer); signal.removeEventListener("abort", abort); }
}

export const absoluteFolder = (path: string) => isAbsolute(path) || win32.isAbsolute(path);
export const historyKey = (harness: string, nativeId: string) => JSON.stringify([harness, nativeId]);

type Record = {
  cwd: string; projectId?: string | null; createdByTerret?: boolean; known?: boolean;
  nativeGone?: boolean; archived?: boolean; removed?: boolean; located?: boolean;
};
type Disposition = Pick<BrowserConversation, "otherReason" | "folderMissing"> & { hiddenProjects: Project[] };

export class HistoryPolicy {
  private readonly dataDir: string;
  private readonly chatsDir: string;
  private readonly reads = new Map<string, Promise<boolean>>();
  private readonly spent = new Map<string, number>();

  constructor(dataDir: string, chatsDir: string) {
    this.dataDir = dataDir;
    this.chatsDir = chatsDir;
  }

  privateChat(cwd: string, projectId?: string | null) {
    return projectId === CHATS_PROJECT_ID || insideFolder(this.chatsDir, cwd);
  }

  nativeFolder(cwd: string) {
    return absoluteFolder(cwd) && !insideFolder(this.dataDir, cwd);
  }

  async evaluate(row: Record, signal: AbortSignal | undefined, options: {
    project?: Project; hiddenRoot?: Project; failed?: (err: unknown) => void; discoveryOnly?: boolean;
  } = {}) {
    const temp = insideFolder(tmpdir(), row.cwd);
    const privateChat = this.privateChat(row.cwd, row.projectId);
    const listable = !privateChat && (row.located || this.nativeFolder(row.cwd) && !temp && (!row.createdByTerret || row.known));
    const readable = (!options.discoveryOnly || listable || !!row.nativeGone) &&
      absoluteFolder(row.cwd) && await this.readable(row.cwd, signal, options.failed);
    const hiddenProjects = [options.project, options.hiddenRoot].filter((p): p is Project => !!p?.hidden);
    const display: Disposition = { hiddenProjects };
    if (!privateChat) {
      if (row.removed) { display.otherReason = "removed"; display.folderMissing = !readable; }
      else if (!row.archived) {
        if (!readable) display.otherReason = "missingFolder";
        else if (hiddenProjects.length) display.otherReason = "hiddenFolder";
        else if (temp && !row.known) display.otherReason = "tempFolder";
      }
    }
    return { listable: listable && readable, reconcile: readable && (listable || !!row.nativeGone), privateChat, display };
  }

  static hiddenRoot(project: Project, projects: Map<string, Project>, facts: ResultOf<"project.sidebarFolders">) {
    const root = facts.repositories[project.id];
    return root ? projects.get(folderKey(root)) : undefined;
  }

  /** Cache failures too. Hundreds of ids can share one offline drive. */
  readable(path: string, signal?: AbortSignal, failed?: (err: unknown) => void, verify = false) {
    const key = folderKey(path);
    let read = verify ? undefined : this.reads.get(key);
    if (!read) {
      read = bounded(signal, CALL_MS, s => readFolder(normalizedFolder(path), s)).then(() => true, err => {
        if (err?.code !== "ENOENT" && err?.code !== "ENOTDIR") failed?.(err);
        return false;
      });
      this.reads.set(key, read);
    }
    return read;
  }

  /** A folder can be readable while individual CLI lookups repeatedly hang. */
  async within(path: string, signal: AbortSignal, call: (s: AbortSignal) => Promise<unknown>) {
    const key = folderKey(path), start = Date.now(), spent = this.spent.get(key) ?? 0;
    if (spent >= FOLDER_MS) return;
    try { await bounded(signal, FOLDER_MS - spent, call); }
    finally { this.spent.set(key, spent + Math.max(0, Date.now() - start)); }
  }
}

async function readFolder(path: string, signal: AbortSignal): Promise<void> {
  const dir = await opendir(path);
  try { signal.throwIfAborted(); await dir.read(); } finally { await dir.close(); }
}
