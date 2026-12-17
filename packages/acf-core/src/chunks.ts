import type { Store } from "./store.ts";
import { invalid, nonempty, object, strings } from "./work-records.ts";
import type { Result } from "./types.ts";

type ChunkSpec = { title: string; expectedPaths: string[] };
export function chunkSpecs(value: unknown): Result<ChunkSpec[]> {
  if (!Array.isArray(value) || !value.length) return invalid("Supply a nonempty chunks list.");
  const chunks: ChunkSpec[] = [];
  for (const entry of value) {
    if (!object(entry) || !nonempty(entry.title) || !strings(entry.expectedPaths ?? [])) return invalid("Give each chunk a title and optional expectedPaths.");
    chunks.push({ title: entry.title, expectedPaths: (entry.expectedPaths ?? []) as string[] });
  }
  return { ok: true, value: chunks };
}
export function insertChunks(store: Store, task: string, decision: string, chunks: ChunkSpec[]): void {
  const insert = store.db.prepare("INSERT INTO chunks (id, task, decision, title, expected_paths) VALUES (?, ?, ?, ?, ?)");
  for (const c of chunks) insert.run(store.ids(), task, decision, c.title, JSON.stringify(c.expectedPaths));
}
export function chunkScope(store: Store, task: string): string[] {
  return store.db.prepare(`SELECT DISTINCT f.value AS path FROM chunks c JOIN submissions s ON s.id = c.submission,
    json_each(s.files) f WHERE c.task = ? ORDER BY path`).all(task).map(r => r.path as string);
}
