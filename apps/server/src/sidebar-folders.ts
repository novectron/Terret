import { folderKey } from "@terret/platform";
import { stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { listWorktrees } from "@terret/git";
import type { Project, ResultOf } from "@terret/protocol";

const absent = (err: unknown) => ["ENOENT", "ENOTDIR"].includes((err as NodeJS.ErrnoException).code ?? "");

/** These are display facts. A missing or temporarily unreadable directory never changes stored history. */
export async function sidebarFolders(projects: Project[], includeHidden = false): Promise<ResultOf<"project.sidebarFolders">> {
  const paths = new Map(projects.map(p => [folderKey(p.path), p.path]));
  const result: ResultOf<"project.sidebarFolders"> = { missing: [], repositories: {} };
  const ancestry = new Map<string, Promise<string | undefined>>();

  function repository(path: string): Promise<string | undefined> {
    const cached = ancestry.get(path);
    if (cached) return cached;
    const read = findRepository(path);
    ancestry.set(path, read);
    return read;
  }
  async function findRepository(path: string): Promise<string | undefined> {
    try {
      // Only a checkout with a .git file can be a linked worktree. Ordinary folders need no git process.
      if (!(await stat(join(path, ".git"))).isFile()) return;
    } catch (err) {
      if (absent(err) && dirname(path) !== path) return repository(dirname(path));
      return;
    }
    const [first] = await listWorktrees(path);
    if (!first) return;
    const main = resolve(first.path);
    if (folderKey(main) !== folderKey(path) && await stat(main).then(s => s.isDirectory(), () => false)) return paths.get(folderKey(main)) ?? main;
  }

  async function inspect(p: Project) {
    if (p.hidden && !includeHidden) return;
    try {
      if (!(await stat(p.path)).isDirectory()) { result.missing.push(p.id); return; }
    } catch (err) {
      if (absent(err)) result.missing.push(p.id);
      return;
    }
    const main = await repository(p.path);
    if (main) result.repositories[p.id] = main;
  }
  // Bound simultaneous Git processes when a history includes many separate checkouts.
  const pending = projects.values();
  await Promise.all(Array.from({ length: Math.min(8, projects.length) }, async () => {
    for (const project of pending) await inspect(project);
  }));
  return result;
}
