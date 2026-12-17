import { readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { SDKSessionInfo } from "@anthropic-ai/claude-agent-sdk";
import type { NativeTranscriptIndex } from "@terret/harness-api";
import type { NativeSessionRef } from "@terret/protocol";

export const claudeProjectsDir = () => join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "projects");

/** The SDK and CLI report the same missing id on resume. */
export const CLAUDE_RESUME_ERROR_SUBTYPE = "error_during_execution";
export const CLAUDE_RESUME_NOT_FOUND = "No conversation found with session ID: ";
export const CLAUDE_ERROR_RESULT = "Claude Code returned an error result: ";

export function hasMissingResumeDiagnostic(id: string, stderr: string): boolean {
  return stderr.split(/\r?\n/).some(line => line.trimEnd().endsWith(CLAUDE_RESUME_NOT_FOUND + id));
}

export async function missingClaudeResume(id: string, failure: unknown, stderr: string): Promise<boolean> {
  if (!(failure instanceof Error)) return false;
  const missing = CLAUDE_RESUME_NOT_FOUND + id;
  const stderrMatch = failure.message.startsWith("Claude Code process exited with code ")
    && hasMissingResumeDiagnostic(id, stderr + "\n" + failure.message);
  if (failure.message !== CLAUDE_ERROR_RESULT + missing && !stderrMatch) return false;
  // An unreadable directory cannot rule out a transcript left there by a failed move.
  return indexClaudeTranscripts(AbortSignal.timeout(5_000)).then(index => index(id) === false, () => false);
}

export function sessionRef(s: SDKSessionInfo, cwd?: string): NativeSessionRef {
  return {
    nativeId: s.sessionId,
    title: (s.customTitle || s.summary || s.firstPrompt || "Untitled").split(/\r?\n/)[0]!.slice(0, 200),
    customTitle: s.customTitle || null, summary: s.summary, firstPrompt: s.firstPrompt ?? null,
    cwd: s.cwd ?? cwd ?? null, createdAt: s.createdAt ?? null, updatedAt: s.lastModified,
    branch: s.gitBranch ?? null, archived: !!s.archived, createdByTerret: false,
  };
}

/** getSessionInfo can miss an image-only prompt or a transcript left behind by relocation. */
export async function indexClaudeTranscripts(signal: AbortSignal): Promise<NativeTranscriptIndex> {
  const key = (name: string) => process.platform === "win32" ? name.toLowerCase() : name;
  const ids = new Set<string>(), visited = new Set<string>();
  const directories = [await realpath(claudeProjectsDir())];
  let complete = true;
  while (directories.length) {
    signal.throwIfAborted();
    const directory = directories.pop()!;
    if (visited.has(directory)) continue;
    visited.add(directory);
    const entries = await readdir(directory, { withFileTypes: true }).catch(() => { complete = false; return []; });
    for (const entry of entries) {
      const path = join(directory, entry.name);
      const name = key(entry.name);
      if (!entry.isDirectory() && name.endsWith(".jsonl")) ids.add(name.slice(0, -6));
      if (entry.isDirectory()) directories.push(path);
      else if (entry.isSymbolicLink()) {
        try { if ((await stat(path)).isDirectory()) directories.push(await realpath(path)); }
        catch { complete = false; }
      }
    }
  }
  signal.throwIfAborted();
  return id => ids.has(key(id)) || (complete ? false : undefined);
}
