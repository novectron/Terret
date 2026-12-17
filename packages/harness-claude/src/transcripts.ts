import { createHash, randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { constants, createReadStream } from "node:fs";
import fs from "node:fs/promises";
import { join, resolve } from "node:path";
import { folderKey } from "@terret/platform";
import { claudeProjectsDir as projectsDir } from "./native-info.ts";

const prefixLength = 200;
const sanitize = (cwd: string) => resolve(cwd).replace(/[^a-zA-Z0-9]/g, "-");
const pathKey = (name: string) => process.platform === "win32" ? name.toLowerCase() : name;

/** Claude Agent SDK hashes the original UTF-16 path with a signed 32-bit accumulator. */
export function claudeProjectName(cwd: string): string {
  const path = resolve(cwd), name = sanitize(path);
  if (name.length <= prefixLength) return name;
  let hash = 0;
  for (let i = 0; i < path.length; i++) hash = (31 * hash + path.charCodeAt(i)) | 0;
  return name.slice(0, prefixLength) + "-" + Math.abs(hash).toString(36);
}

const hasCode = (err: unknown, code: string) => (err as NodeJS.ErrnoException).code === code;

async function directory(path: string): Promise<boolean> {
  try {
    if (!(await fs.lstat(path)).isDirectory()) throw new Error("Expected a transcript directory at " + path);
    return true;
  } catch (err) { if (hasCode(err, "ENOENT")) return false; throw err; }
}

async function recordedFolder(path: string) {
  const file = await fs.open(path, "r");
  try {
    const size = (await file.stat()).size;
    const buf = Buffer.alloc(Math.min(size, 65536));
    const read = async (position: number) => buf.toString("utf8", 0, (await file.read(buf, 0, buf.length, position)).bytesRead);
    const recorded = (line: string, field: "cwd" | "relocatedCwd") => {
      try {
        const value: unknown = JSON.parse(line)?.[field];
        if (typeof value === "string") return folderKey(value);
      } catch { /* The buffer can start or end within a transcript row. */ }
    };
    const tail = await read(size - buf.length);
    const moved = tail.split("\n").reverse().map(line => recorded(line, "relocatedCwd")).find(Boolean);
    if (moved) return moved;
    const head = size <= buf.length ? tail : await read(0);
    for (const line of head.split("\n")) {
      const cwd = recorded(line, "cwd");
      if (cwd) return cwd;
    }
  } finally { await file.close(); }
}

async function fallbackProjects(root: string, cwd: string, exclude: string[]) {
  const name = claudeProjectName(cwd);
  if (name.length <= prefixLength || !await directory(root)) return [];
  const prefix = pathKey(name.slice(0, prefixLength) + "-");
  const skip = new Set(exclude.map(pathKey));
  return (await fs.readdir(root, { withFileTypes: true })).flatMap(entry => {
    const path = join(root, entry.name);
    return entry.isDirectory() && pathKey(entry.name).startsWith(prefix) && !skip.has(pathKey(path)) ? [path] : [];
  });
}

async function transcriptNames(folder: string) {
  return (await fs.readdir(folder, { withFileTypes: true }))
    .filter(entry => entry.isFile() && /^[\w-]+\.jsonl$/.test(entry.name)).map(entry => entry.name);
}

async function projectFolders(root: string, cwd: string, nativeIds: ReadonlySet<string>, exclude: string[] = []): Promise<string[]> {
  const exact = join(root, claudeProjectName(cwd));
  const folders = await directory(exact) ? [exact] : [];
  for (const folder of await fallbackProjects(root, cwd, [exact, ...exclude])) {
    if ((await transcriptNames(folder)).some(name => nativeIds.has(name.slice(0, -6)))) folders.push(folder);
  }
  return folders;
}

async function relocationTarget(root: string, cwd: string, canonical: string, exclude: string[]) {
  if (await directory(canonical)) return canonical;
  const key = folderKey(cwd);
  for (const folder of await fallbackProjects(root, cwd, [canonical, ...exclude])) {
    const paths = await Promise.all((await transcriptNames(folder)).map(name => recordedFolder(join(folder, name))));
    if (paths.length && paths.every(path => path === key)) return folder;
  }
}

/** A hard link claims the name exclusively and keeps the same bytes even if another writer is open. */
async function moveFile(source: string, target: string, moveChildren?: () => Promise<boolean>): Promise<boolean> {
  try { await fs.link(source, target); }
  catch (err) {
    if (!hasCode(err, "EEXIST")) throw err;
    // An earlier attempt may have linked the file before a Windows lock prevented unlink.
    const a = await fs.lstat(source, { bigint: true }), b = await fs.lstat(target, { bigint: true });
    if (!a.ino || a.dev !== b.dev || a.ino !== b.ino) return false;
  }
  if (moveChildren && !await moveChildren()) return false;
  await fs.unlink(source);
  return true;
}

async function mergeFolder(source: string, target: string, conflicts: string[]): Promise<void> {
  const before = conflicts.length;
  for (const entry of await fs.readdir(source, { withFileTypes: true })) {
    const from = join(source, entry.name), to = join(target, entry.name);
    if (entry.isDirectory()) {
      try { await fs.mkdir(to); }
      catch (err) {
        if (!hasCode(err, "EEXIST")) throw err;
        if (!(await fs.lstat(to)).isDirectory()) { conflicts.push(from); continue; }
      }
      await mergeFolder(from, to, conflicts);
    } else if (!entry.isFile() || !await moveFile(from, to)) conflicts.push(from);
  }
  if (before === conflicts.length) await fs.rmdir(source);
}

export async function moveClaudeTranscripts(oldCwd: string, newCwd: string, nativeIds: ReadonlySet<string>): Promise<void> {
  const root = projectsDir(), canonical = join(root, claudeProjectName(newCwd));
  if (pathKey(claudeProjectName(oldCwd)) === pathKey(claudeProjectName(newCwd))) return;
  const exact = join(root, claudeProjectName(oldCwd));
  const key = folderKey(oldCwd);
  const matches = new Map<string, string[]>();
  for (const folder of await fallbackProjects(root, oldCwd, [exact, canonical])) {
    const names = [];
    for (const name of await transcriptNames(folder)) {
      if (nativeIds.has(name.slice(0, -6)) || await recordedFolder(join(folder, name)) === key) names.push(name);
    }
    if (names.length) matches.set(folder, names);
  }
  const conflicts: string[] = [];
  const hasExact = await directory(exact);
  if (!hasExact && !matches.size) return;
  const target = await relocationTarget(root, newCwd, canonical, [exact, ...matches.keys()]);
  if (hasExact) {
    if (target) await mergeFolder(exact, target, conflicts);
    else await fs.rename(exact, canonical);
  }
  const destination = target ?? canonical;
  for (const [folder, names] of matches) {
    await fs.mkdir(destination, { recursive: true });
    // A shared long-name prefix identifies candidates. Only move the selected conversations.
    for (const name of names) {
      const id = name.slice(0, -6);
      const children = join(folder, id), targetChildren = join(destination, id);
      const source = join(folder, name);
      const moved = await moveFile(source, join(destination, name), async () => {
        if (!await directory(children)) return true;
        try { await fs.mkdir(targetChildren); }
        catch (err) {
          if (!hasCode(err, "EEXIST")) throw err;
          if (!(await fs.lstat(targetChildren)).isDirectory()) return false;
        }
        const before = conflicts.length;
        await mergeFolder(children, targetChildren, conflicts);
        return conflicts.length === before;
      });
      if (!moved) conflicts.push(source);
    }
    await fs.rmdir(folder).catch(err => { if (!hasCode(err, "ENOTEMPTY")) throw err; });
  }
  if (conflicts.length) throw new Error("Kept conflicting transcript entries in the old folder: " + conflicts.join(", "));
}

/** The SDK writes a new fork's JSONL beside its parent. Only that new conversation belongs to the child chat. */
export async function moveClaudeFork(oldCwd: string, newCwd: string, id: string): Promise<void> {
  const { source, target, transcript } = await transcriptLocation(oldCwd, newCwd, id);
  if (!source) {
    if (pathKey(claudeProjectName(oldCwd)) === pathKey(claudeProjectName(newCwd)) && await fileExists(join(target, transcript))) return;
    throw new Error("Could not find the forked Claude transcript");
  }
  await fs.mkdir(target, { recursive: true });
  if (!await moveFile(join(source, transcript), join(target, transcript))) throw new Error("The forked transcript already exists");
}

async function transcriptLocation(oldCwd: string, newCwd: string, id: string) {
  if (!/^[\w-]+$/.test(id)) throw new Error("Invalid Claude conversation id");
  const root = projectsDir(), target = join(root, claudeProjectName(newCwd)), transcript = id + ".jsonl";
  for (const source of await projectFolders(root, oldCwd, new Set([id]), [target])) {
    if (pathKey(source) !== pathKey(target) && await fileExists(join(source, transcript))) return { source, target, transcript };
  }
  return { target, transcript };
}

/** The SDK message projection drops the provenance and timestamp of saved task notifications. */
export async function savedTaskOutcomes(cwd: string, id: string) {
  const outcomes = new Map<string, { status: "completed" | "failed" | "interrupted"; completedAt?: number; runId?: string }>();
  if (!/^[\w-]+$/.test(id)) return outcomes;
  for (const folder of await projectFolders(projectsDir(), cwd, new Set([id]))) {
    const path = join(folder, id + ".jsonl");
    if (!await fileExists(path)) continue;
    const stream = createReadStream(path, { encoding: "utf8" });
    try {
      for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
        if (!line.includes("task-notification")) continue;
        let row;
        try { row = JSON.parse(line); } catch { continue; }
        if (row.type !== "user" || row.origin?.kind !== "task-notification" || row.origin.subkind) continue;
        const content = row.message?.content;
        const text = typeof content === "string" ? content : Array.isArray(content) ? content[0]?.text : undefined;
        if (typeof text !== "string" || !text.startsWith("<task-notification>")) continue;
        const taskId = /<task-id>([^<]+)<\/task-id>/.exec(text)?.[1];
        const status = /<status>(completed|failed|stopped)<\/status>/.exec(text)?.[1];
        if (!taskId || !status) continue;
        const runId = row.origin.runId, previous = outcomes.get(taskId);
        if (previous?.runId && runId && runId < previous.runId) continue;
        const time = Date.parse(row.timestamp);
        outcomes.set(taskId, { status: status === "failed" ? "failed" : status === "stopped" ? "interrupted" : "completed",
          runId, completedAt: Number.isFinite(time) ? time : undefined });
      }
    } finally { stream.destroy(); }
  }
  return outcomes;
}

export async function claudeTranscript(cwd: string, id: string) {
  if (!/^[\w-]+$/.test(id)) return;
  const file = id + ".jsonl";
  for (const folder of await projectFolders(projectsDir(), cwd, new Set([id]))) {
    const path = join(folder, file);
    if (await fileExists(path)) return path;
  }
}

async function fileExists(path: string) {
  try {
    if (!(await fs.lstat(path)).isFile()) throw new Error("Expected a regular Claude transcript file");
    return true;
  } catch (err) { if (hasCode(err, "ENOENT")) return false; throw err; }
}

async function digest(path: string) {
  const hash = createHash("sha256");
  for await (const part of createReadStream(path)) hash.update(part);
  return hash.digest("hex");
}

async function copyOrVerify(source: string, target: string) {
  if (!await fileExists(target)) {
    const staged = target + "." + randomUUID() + ".tmp";
    try {
      const { atime, mtime } = await fs.stat(source);
      await fs.copyFile(source, staged, constants.COPYFILE_EXCL);
      // A relocate is not a new turn. Sync uses mtime to decide whether a removal is stale.
      await fs.utimes(staged, atime, mtime);
      try { await fs.link(staged, target); }
      catch (err) { if (!hasCode(err, "EEXIST")) throw err; }
    } finally { await fs.unlink(staged).catch(err => { if (!hasCode(err, "ENOENT")) throw err; }); }
  }
  if (!await fileExists(target) || await digest(source) !== await digest(target)) {
    throw new Error("Claude history differs at the destination. Both copies were kept.");
  }
}

async function copyChildren(source: string, target: string, cleanup: boolean) {
  if (!await directory(source)) return;
  if (!cleanup) await fs.mkdir(target, { recursive: true });
  if (!await directory(target)) throw new Error("Claude child history is missing at the destination");
  for (const entry of await fs.readdir(source, { withFileTypes: true })) {
    const from = join(source, entry.name), to = join(target, entry.name);
    if (entry.isDirectory()) await copyChildren(from, to, cleanup);
    else if (!entry.isFile()) throw new Error("Claude child history contains a non-file entry");
    else if (!cleanup) await copyOrVerify(from, to);
    else if (await fileExists(to) && await digest(from) === await digest(to)) await fs.unlink(from);
    else throw new Error("Claude child history changed during relocation. Both copies were kept.");
  }
  if (cleanup) await fs.rmdir(source);
}

/** Publish the transcript after its child tree is ready. An interrupted copy can verify and reuse each file. */
export async function copyClaudeConversation(oldCwd: string, newCwd: string, id: string) {
  const { source, target, transcript } = await transcriptLocation(oldCwd, newCwd, id);
  if (source) {
    await fs.mkdir(target, { recursive: true });
    await copyChildren(join(source, id), join(target, id), false);
    await copyOrVerify(join(source, transcript), join(target, transcript));
  } else if (!await fileExists(join(target, transcript))) {
    throw new Error("Could not find the Claude conversation transcript");
  }
}

export async function hasClaudeLocationSource(oldCwd: string, preparedCwd: string, id: string) {
  const { source, transcript } = await transcriptLocation(oldCwd, preparedCwd, id);
  if (!source) return false;
  // Preparing a destination only copies files. A readable original still owns its child history.
  await digest(join(source, transcript));
  return true;
}

export async function cleanClaudeConversation(oldCwd: string, newCwd: string, id: string) {
  const { source, target, transcript } = await transcriptLocation(oldCwd, newCwd, id);
  if (!source) return;
  const from = join(source, transcript), to = join(target, transcript);
  if (!await fileExists(to) || await digest(from) !== await digest(to)) {
    throw new Error("Claude history changed during relocation. Both copies were kept.");
  }
  await copyChildren(join(source, id), join(target, id), true);
  await fs.unlink(from);
}
