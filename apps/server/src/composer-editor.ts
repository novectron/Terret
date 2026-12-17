import { folderKey, insideFolder } from "@terret/platform";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync } from "node:fs";
import { lstat, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { COMPOSER_EDITOR_MAX_BYTES, EditorEdit, type Settings } from "@terret/protocol";
import { waitForComposerEditor } from "./editors.ts";
import { protectEditorPath } from "./editor-acl.ts";

const key = (value: string) => createHash("sha256").update(value).digest("hex");
const remove = (dir: string) => rm(dir, { recursive: true, force: true, maxRetries: 2 }).catch(() => {});

export class ComposerEditor {
  private readonly active = new Map<string, { edit: Promise<EditorEdit | null>; controller: AbortController }>();
  private securedRoot?: string;
  private readonly dataDir: string;
  constructor(dataDir: string) { this.dataDir = dataDir; }

  get busy() { return this.active.size > 0; }

  private root() {
    const temp = realpathSync.native(tmpdir());
    // Keep the private folder out of system-wide locations where its parent permits deletion.
    if (process.platform === "win32" && !insideFolder(realpathSync.native(homedir()), temp))
      throw new Error("Set TEMP to a folder in your Windows user profile to edit drafts.");
    return join(temp, "terret-composer-" + key(folderKey(this.dataDir)));
  }

  private receipt(id: string) {
    const root = this.root();
    if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return;
    return join(root, key(id) + ".json");
  }

  private secureRoot(root: string) {
    if (this.securedRoot === root) return;
    if (!lstatSync(root).isDirectory()) throw new Error("The temporary editor folder is unavailable.");
    protectEditorPath(root, true);
    this.securedRoot = root;
  }

  /** Only the holder of the data-folder lock sweeps interrupted temporary files. */
  async clean() {
    const root = this.root();
    if (!(await lstat(root).catch(() => null))?.isDirectory()) return;
    this.secureRoot(root);
    const entries = await readdir(root);
    await Promise.all(entries.filter(name => /^edit-[a-z\d]{6}$/i.test(name)).map(name => remove(join(root, name))));
  }

  status(id: string): EditorEdit | null {
    const path = this.receipt(id);
    if (!path || !lstatSync(path, { throwIfNoEntry: false })?.isFile()) return null;
    this.secureRoot(this.root());
    return EditorEdit.parse(JSON.parse(readFileSync(path, "utf8")));
  }

  resolve(id: string, token: string) {
    if (this.status(id)?.token === token) rmSync(this.receipt(id)!, { force: true });
  }

  retire(id: string) {
    this.active.get(id)?.controller.abort();
    const receipt = this.receipt(id);
    if (receipt) rmSync(receipt, { force: true });
  }

  start(id: string, text: string, intent: EditorEdit["intent"], settings: Settings["editor"], folders: readonly string[], env = process.env) {
    const pending = this.active.get(id);
    if (pending) return pending.edit;
    const controller = new AbortController();
    const edit = this.edit(id, text, intent, settings, folders, env, controller.signal)
      .then(result => controller.signal.aborted ? null : result).finally(() => this.active.delete(id));
    this.active.set(id, { edit, controller });
    return edit;
  }

  private async edit(id: string, text: string, intent: EditorEdit["intent"], settings: Settings["editor"], folders: readonly string[],
    env: NodeJS.ProcessEnv, signal: AbortSignal) {
    const saved = this.status(id);
    if (saved) return saved;
    if (Buffer.byteLength(text) > COMPOSER_EDITOR_MAX_BYTES) throw new Error("The draft exceeds the external editor's 1 MiB limit.");
    const root = this.root();
    mkdirSync(root, { recursive: true, mode: 0o700 });
    this.secureRoot(root);
    const dir = await mkdtemp(join(root, "edit-"));
    const file = join(dir, "draft.md");
    try {
      if (signal.aborted) return null;
      protectEditorPath(dir, true);
      await writeFile(file, text, { flag: "wx", mode: 0o600 });
      if (signal.aborted) return null;
      await waitForComposerEditor(file, settings, env, folders);
      if (signal.aborted) return null;
      const info = await lstat(file);
      if (!info.isFile()) throw new Error("The editor must save the draft as a regular file.");
      if (info.size > COMPOSER_EDITOR_MAX_BYTES) throw new Error("The edited draft exceeds the 1 MiB limit.");
      const bytes = await readFile(file);
      let edited: string;
      try { edited = new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/\r\n?/g, "\n"); }
      catch { throw new Error("Save the draft as UTF-8 text in the external editor."); }
      if (edited === text) return null;
      const edit = { token: randomUUID(), original: text, text: edited, intent };
      const staged = join(dir, "returned.json");
      await writeFile(staged, "", { flag: "wx", mode: 0o600 });
      protectEditorPath(staged, false);
      await writeFile(staged, JSON.stringify(edit));
      // Deletion must either win here or unlink the published receipt itself.
      if (signal.aborted) return null;
      renameSync(staged, join(root, key(id) + ".json"));
      return edit;
    } finally { await remove(dir); }
  }
}
