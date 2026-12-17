import { folderKey } from "@terret/platform";
import { HarnessDefaults, ProjectScripts, type Project } from "@terret/protocol";
import type { NativeHistoryRepo } from "./native-history.ts";
import type { Store } from "./store.ts";

const projectColumns = "id, path, name, created_at AS createdAt, pinned, hidden, sync_only AS discovered, session_defaults AS defaults";
type RawProject = Omit<Project, "pinned" | "hidden" | "defaults" | "discovered"> & { pinned: number; hidden: number; defaults: string | null; discovered: number };
const toProject = ({ defaults, discovered, ...r }: RawProject): Project => ({
  ...(discovered && { discovered: true }),
  ...r, pinned: !!r.pinned, hidden: !!r.hidden,
  ...(defaults && { defaults: HarnessDefaults.parse(JSON.parse(defaults)) }),
});

export class ProjectsRepo {
  private readonly store: Store;
  private readonly native: NativeHistoryRepo;

  constructor(store: Store, native: NativeHistoryRepo) {
    this.store = store;
    this.native = native;
  }

  private get db() { return this.store.db; }

  listProjects(showSynced?: boolean): Project[] {
    const visible = showSynced === undefined ? "" : `WHERE NOT sync_only OR pinned
      OR EXISTS (SELECT 1 FROM sessions WHERE project_id = projects.id)
      OR EXISTS (SELECT 1 FROM teams WHERE project_id = projects.id)
      OR (? AND EXISTS (SELECT 1 FROM native_entries WHERE project_id = projects.id AND removed_at IS NULL))`;
    return (this.db.prepare(`SELECT ${projectColumns} FROM projects ${visible} ORDER BY pinned DESC, name COLLATE NOCASE`)
      .all(...(showSynced === undefined ? [] : [Number(showSynced)])) as RawProject[]).map(toProject);
  }

  findProjectByPath(path: string): Project | undefined {
    const r = this.db.prepare(`SELECT ${projectColumns} FROM projects WHERE path_key = ?`).get(folderKey(path)) as RawProject | undefined;
    return r && toProject(r);
  }

  getProject(id: string): Project | undefined {
    const r = this.db.prepare(`SELECT ${projectColumns} FROM projects WHERE id = ?`).get(id) as RawProject | undefined;
    return r && toProject(r);
  }

  insertProject(p: Omit<Project, "pinned" | "hidden"> & { pinned?: boolean; hidden?: boolean }, syncOnly = false): void {
    this.db.prepare("INSERT INTO projects (id, path, path_key, name, created_at, pinned, hidden, sync_only) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(p.id, p.path, folderKey(p.path), p.name, p.createdAt, Number(p.pinned ?? true), Number(p.hidden ?? false), Number(syncOnly));
  }

  setProjectDefaults(id: string, defaults: HarnessDefaults): void {
    this.db.prepare("UPDATE projects SET session_defaults = ? WHERE id = ?").run(JSON.stringify(defaults), id);
  }

  scripts(id: string): ProjectScripts {
    const row = this.db.prepare("SELECT scripts FROM projects WHERE id = ?").get(id);
    return row?.scripts ? ProjectScripts.parse(JSON.parse(String(row.scripts))) : {};
  }

  setScripts(id: string, scripts: ProjectScripts): void {
    this.db.prepare("UPDATE projects SET scripts = ? WHERE id = ?").run(JSON.stringify(scripts), id);
  }

  keepProject(id: string): void {
    this.db.prepare("UPDATE projects SET sync_only = 0 WHERE id = ? AND sync_only").run(id);
  }

  setProjectVisibility(id: string, pinned: boolean, hidden: boolean): Project {
    this.db.prepare("UPDATE projects SET pinned = ?, hidden = ? WHERE id = ?").run(Number(pinned), Number(hidden), id);
    return this.getProject(id)!;
  }

  relocateProject(id: string, path: string): void {
    this.db.prepare("UPDATE projects SET path = ?, path_key = ? WHERE id = ?").run(path, folderKey(path), id);
  }

  deleteProject(id: string): void {
    this.store.transaction(() => {
      this.native.rememberRemoved("project_id", id, Date.now());
      this.db.prepare("DELETE FROM projects WHERE id = ?").run(id);
    });
  }
}
