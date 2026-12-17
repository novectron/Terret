import { isTeamMember } from "./session-membership.ts";
import { folderKey } from "@terret/platform";
import { randomUUID } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { HarnessSession } from "@terret/harness-api";
import {
  ErrorCode,
  RpcError,
  type SessionFolders,
  type EffectiveWorkspace,
} from "@terret/protocol";
import type { SessionCore } from "./session-core.ts";
import * as projects from "./projects.ts";
import * as registry from "./harness-registry.ts";
import * as launch from "./launch-config.ts";

export function confirmWorkspace(report: EffectiveWorkspace | undefined, { cwd, extraRoots }: SessionFolders, removed?: Set<string>) {
  const roots = report?.reportedRoots;
  if (!report || report.note || folderKey(report.cwd) !== folderKey(cwd) || (removed && !roots) ||
    extraRoots.some(root => !roots?.some(item => folderKey(item.path) === folderKey(root))) ||
    roots?.some(item => item.sessionGrant && folderKey(item.path) !== folderKey(cwd) && removed?.has(folderKey(item.path))))
    throw new Error(report?.note ?? "The CLI did not confirm the requested workspace folders.");
  return report;
}

export async function sessionWorkspace(core: SessionCore, sessionId: string, change?: SessionFolders & { version: string }): Promise<EffectiveWorkspace & { version: string }> {
  const entry = core.entry(sessionId);
  const { summary } = entry;
  const adapter = registry.harness(core, summary.harness);
  if (isTeamMember(core, sessionId) || !adapter.capabilities.workspaceFolders)
    throw new Error("Workspace folders require a solo chat with CLI support.");
  const existing = { cwd: summary.cwd, extraRoots: summary.settings.extraRoots ?? [] };
  const version = entry.foldersVersion ??= randomUUID();
  if (!change) {
    const report = await entry.live?.readWorkspace?.() ?? { ...existing, note: "The CLI is closed. These folders are saved for its next launch." };
    return { ...report, ...existing, version };
  }
  return core.lifecycle.whileGoingOffline([entry], async () => {
    if (change.version !== entry.foldersVersion)
      throw new RpcError(ErrorCode.Conflict, "Workspace folders changed. Reopen the sheet to review the current folders.");
    if (summary.archived || core.isBusy(entry, "delegation"))
      throw new RpcError(ErrorCode.Conflict, "Finish the current work before changing workspace folders.");
    const directory = (path: string) => {
      if (!isAbsolute(path) || !statSync(path, { throwIfNoEntry: false })?.isDirectory())
        throw new Error("Choose an existing folder with an absolute path.");
      return realpathSync.native(path);
    };
    const cwd = folderKey(change.cwd) === folderKey(existing.cwd) ? existing.cwd : directory(change.cwd);
    const extraRoots = [...new Map(change.extraRoots.map(path => {
      const root = directory(path);
      return [folderKey(root), root];
    })).values()].filter(path => folderKey(path) !== folderKey(cwd));
    if (cwd !== existing.cwd) await projects.requireAddedFolder(core, cwd);
    for (const root of extraRoots) {
      if (!existing.extraRoots.some(path => folderKey(path) === folderKey(root))) await projects.requireAddedFolder(core, root);
    }
    core.requireNativeHistory(sessionId);
    const folders = { cwd, extraRoots };
    const removed = new Set(existing.extraRoots.map(folderKey).filter(root => !extraRoots.some(path => folderKey(path) === root)));
    let report: EffectiveWorkspace | undefined;
    let next: HarnessSession | undefined;
    try {
      await core.lifecycle.closeLive(entry);
      await core.lifecycle.launch(entry, { folders, confirm: async (live, scope) => {
        next = live;
        report = confirmWorkspace(await live.readWorkspace?.(), folders, removed);
        const settings = { ...next.settings(), extraRoots };
        settings.transcriptCwd = summary.nativeId ? scope.transcriptCwd : undefined;
        core.updateSummary(entry, { cwd: report.cwd, settings }, false);
        entry.foldersVersion = randomUUID();
      } });
      return { ...report!, version: entry.foldersVersion! };
    } catch (error) {
      await next?.close().catch(err => core.log.warn("could not close workspace adapter", { sessionId, err: String(err) }));
      const settings = launch.preserveResumeRoots(core, sessionId, summary.harness, summary.settings, existing.extraRoots);
      core.updateSummary(entry, { status: "idle", settings }, false, false);
      throw error;
    }
  }, "workspace");
}
