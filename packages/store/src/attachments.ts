import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { folderKey } from "@terret/platform";
import { managedAttachmentPrefix, type UserInput } from "@terret/protocol";

const snapshotName = /^(?:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}|native-[a-f0-9]{64})\.[a-z0-9]+$/i;
const snapshotRef = /terret-attachment:((?:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}|native-[a-f0-9]{64})\.[a-z0-9]+)/gi;
export const attachmentFolder = (dataDir: string) => resolve(dataDir, "attachments");
export const attachmentViewerCache = (dataDir: string) => resolve(dataDir, "cache", "attachments");

export function newAttachmentId(extension: string) {
  return managedAttachmentPrefix + randomUUID() + extension;
}

export function importNativeAttachment(dataDir: string, bytes: Uint8Array, extension: string): string {
  if (!/^[a-z0-9]+$/i.test(extension)) throw new Error(`Unsupported attachment extension: ${extension}`);
  const folder = attachmentFolder(dataDir);
  const name = `native-${createHash("sha256").update(bytes).digest("hex")}.${extension.toLowerCase()}`;
  mkdirSync(folder, { recursive: true });
  try { writeFileSync(join(folder, name), bytes, { flag: "wx" }); }
  catch (err) { if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err; }
  return managedAttachmentPrefix + name;
}

export function attachmentPath(dataDir: string, id: string): string | undefined {
  if (!id.startsWith(managedAttachmentPrefix)) return;
  const name = id.slice(managedAttachmentPrefix.length);
  if (!snapshotName.test(name)) throw new Error("Invalid saved attachment ID.");
  return join(attachmentFolder(dataDir), name);
}

export function resolveInputAttachments(dataDir: string, input: UserInput): UserInput {
  return input.map(part => {
    if (part.type !== "document" && part.type !== "image") return part;
    const path = attachmentPath(dataDir, part.path);
    return path ? { ...part, path } : part;
  });
}

export function storeInputAttachments(dataDir: string, input: UserInput): UserInput {
  const folder = folderKey(attachmentFolder(dataDir));
  return input.map(part => {
    if (part.type !== "document" && part.type !== "image") return part;
    const name = basename(part.path);
    return snapshotName.test(name) && folderKey(dirname(part.path)) === folder
      ? { ...part, path: managedAttachmentPrefix + name } : part;
  });
}

const REFERENCE_QUERIES = [
  "SELECT draft AS json FROM composer_drafts WHERE draft LIKE '%terret-attachment:%'",
  "SELECT input AS json FROM turn_queue WHERE input LIKE '%terret-attachment:%'",
  "SELECT input AS json FROM goal_setup WHERE input LIKE '%terret-attachment:%'",
  "SELECT content AS json FROM goal_setup WHERE content LIKE '%terret-attachment:%'",
  "SELECT json FROM items WHERE json LIKE '%terret-attachment:%'",
  "SELECT json FROM child_items WHERE json LIKE '%terret-attachment:%'",
  "SELECT prompt AS json FROM prompt_history WHERE prompt LIKE '%terret-attachment:%'",
] as const;

export function reclaimUnusedAttachments(dataDir: string, db: DatabaseSync): string[] {
  const folder = attachmentFolder(dataDir);
  if (!existsSync(folder)) return [];
  const candidates = readdirSync(folder, { withFileTypes: true })
    .filter(entry => entry.isFile() && snapshotName.test(entry.name))
    .map(entry => entry.name);
  if (!candidates.length) return [];
  const referenced = new Set<string>();
  for (const sql of REFERENCE_QUERIES) {
    for (const row of db.prepare(sql).all() as { json: string }[]) {
      snapshotRef.lastIndex = 0;
      for (let match = snapshotRef.exec(row.json); match; match = snapshotRef.exec(row.json)) {
        referenced.add(match[1]!.toLowerCase());
      }
    }
  }
  const removed: string[] = [];
  for (const name of candidates) {
    if (referenced.has(name.toLowerCase())) continue;
    rmSync(join(folder, name), { force: true });
    removed.push(name);
  }
  return removed;
}
