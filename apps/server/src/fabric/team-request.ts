import { insideFolder, relativePath } from "@terret/platform";
import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import type { PendingRequest, TeamRequest } from "@terret/protocol";
import { changePaths } from "./attribution.ts";

function requestTitle(request: PendingRequest): string {
  switch (request.kind) {
    case "command": return "Run a command";
    case "tool": return "Use a tool";
    case "file_change": return "Review file changes";
    case "permissions": return "Grant additional access";
    case "plan_approval": return "Approve a plan";
    case "question": return "Answer a question";
    case "mcp_elicitation": return "Review an MCP request";
  }
}

/** A new file can be under an existing junction that leads out of the project. */
function outsideFolders(path: string, cwd: string, roots: string[]): boolean {
  let existing = resolve(cwd, path);
  if (!path || !roots.some(root => insideFolder(root, existing))) return true;
  try {
    while (!lstatSync(existing, { throwIfNoEntry: false })) {
      const parent = dirname(existing);
      if (parent === existing) return true;
      existing = parent;
    }
    const target = realpathSync.native(existing);
    return !roots.some(root => insideFolder(realpathSync.native(root), target));
  } catch { return true; }
}

/** Inspect path arguments before shortening the input for display. */
function inputHasOutsidePath(input: unknown, outside: (path: string) => boolean, field = ""): boolean {
  if (Array.isArray(input)) return input.some(item => inputHasOutsidePath(item, outside, field));
  if (input && typeof input === "object") return Object.entries(input).some(([key, value]) =>
    inputHasOutsidePath(value, outside, field === "fileSystem" && (key === "read" || key === "write") ? "paths" : key));
  return typeof input === "string" && /(?:paths?|folders?|directory|directories|^cwd|pattern|source|destination|target|file(?:name)?)$/i.test(field) && outside(input);
}

/**
 * A path inside the member's own work folder, relative to it. A path in the other folder keeps that folder's
 * name in front (an agent in its task folder editing the main copy must not look like a task-folder edit).
 */
function shown(path: string, cwd: string, own: string, other?: string): string {
  const full = resolve(cwd, path);
  const inside = (folder: string) => { const rel = relativePath(folder, full); return rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel.replaceAll("\\", "/") : null; };
  const mine = inside(own);
  if (mine) return mine;
  const theirs = other && inside(other);
  return theirs ? basename(other) + "/" + theirs : path;
}

/** Project only what the Action center shows. Diffs and full tool inputs stay in chat. */
export function teamRequest(request: PendingRequest, cwd: string, projectFolder?: string, taskFolder?: string): TeamRequest {
  const label = { id: request.id, title: requestTitle(request) };
  if (!projectFolder) return { ...label, kind: "summary" };
  const roots = taskFolder ? [projectFolder, taskFolder] : [projectFolder];
  const outside = (path: string) => outsideFolders(path, cwd, roots);
  const show = (path: string) => taskFolder ? shown(path, cwd, taskFolder, projectFolder) : shown(path, cwd, projectFolder);
  const inMain = (path: string) => { const full = resolve(cwd, path); return !!taskFolder && insideFolder(projectFolder, full) && !insideFolder(taskFolder, full); };
  const allowDeny = "choices" in request && request.choices.some(c => c.id === "allow") && request.choices.some(c => c.id === "deny");
  const base = { ...label, defaultToNo: request.defaultToNo, outsideFolders: false, allowDeny, reason: request.kind === "tool" ? null : request.reason, asksAccess: false, mainCopy: false };
  switch (request.kind) {
    // A description standing in for a missing command is never shown as the command.
    case "command": return { ...base, kind: request.kind, command: request.commandKnown === false ? "" : request.command, outsideFolders: outside(request.cwd ?? cwd),
      // Only an explicit working folder says where the command acts; a session falls back to the project root
      // even when its member works in a task folder, so the fallback would flag every command.
      asksAccess: !!request.grantsAccess, mainCopy: !!request.cwd && inMain(request.cwd) };
    case "file_change": return { ...base, kind: request.kind, outsideFolders: changePaths(request.changes).some(outside), asksAccess: !!request.grantRoot,
      mainCopy: changePaths(request.changes).some(inMain),
      changes: request.changes.map(({ path, kind, movePath }) => movePath ? { kind: "move", path: show(path), movePath: show(movePath) }
        : { kind: kind === "update" ? "modify" : kind, path: show(path) }) };
    case "tool": return { ...base, kind: request.kind, name: request.name, hasDetails: request.input != null || !!request.reason,
      outsideFolders: inputHasOutsidePath(request.input, outside), mainCopy: inputHasOutsidePath(request.input, inMain) };
    case "permissions": return { ...base, kind: request.kind, outsideFolders: inputHasOutsidePath(request.permissions, outside) };
    default: return { ...base, kind: request.kind };
  }
}
