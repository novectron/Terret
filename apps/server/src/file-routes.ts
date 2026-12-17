import { realpathSync } from "node:fs";
import type { ParamsOf, Settings } from "@terret/protocol";
import type { Router } from "./router.ts";
import type { FileIndex } from "./files.ts";
import type { ComposerEditor } from "./composer-editor.ts";
import type { ComposerShell } from "./composer-shell.ts";
import type { SessionCore } from "./session-core.ts";
import { readSessionFile } from "./session-file.ts";
import { openInEditor, probeEditors } from "./editors.ts";
import { editorFolders, requireAddedFolder, trustedProject } from "./projects.ts";
import { fileFolder, terminalFolder } from "./session-transcript.ts";

type Options = {
  files: FileIndex;
  composer: ComposerEditor;
  shell: ComposerShell;
  editor(): Settings["editor"];
  stopping(): boolean;
  evaluate(): void;
  composeReady(id: string, clientId: string): void;
};

export function registerFileRoutes(router: Router, sm: SessionCore, opts: Options) {
  const ok = { ok: true as const };
  const folder = (ref: ParamsOf<"files.read"> | ParamsOf<"files.list">["root"]) =>
    "projectId" in ref ? trustedProject(sm, ref.projectId).path :
      fileFolder(sm, ref.sessionId, "childId" in ref ? ref.childId : undefined);
  router
    .handle("files.list", params => opts.files.browse(folder(params.root), params))
    .handle("files.read", p => readSessionFile(folder(p), p.path, p.line))
    .handle("files.openInEditor", async p => {
      await openInEditor(folder(p), p.path, p.line, opts.editor(), editorFolders(sm));
      return ok;
    })
    .handle("editors.list", () => probeEditors(process.env, editorFolders(sm)))
    .handle("editors.composeStatus", ({ id }) => id === "new" || sm.repos.sessions.getSession(id) ? opts.composer.status(id) : null)
    .handle("editors.composeResolve", ({ id, token }) => {
      if (id === "new" || sm.repos.sessions.getSession(id)) opts.composer.resolve(id, token);
      return ok;
    })
    .handle("editors.compose", async ({ id, text, intent }, { clientId }) => {
      const folders = editorFolders(sm);
      const edit = opts.composer.start(id, text, intent, opts.editor(), folders);
      opts.evaluate();
      try {
        const result = await edit;
        if (opts.stopping() || id !== "new" && !sm.repos.sessions.getSession(id)) return null;
        if (result) opts.composeReady(id, clientId);
        return result;
      } finally { opts.evaluate(); }
    })
    .handle("files.search", async ({ cwd, query, limit }) => {
      const folder = realpathSync.native(cwd);
      await requireAddedFolder(sm, folder);
      return opts.files.search(folder, query, limit);
    })
    .handle("terminal.command.run", ({ sessionId, command }) => (opts.shell.run(sessionId, terminalFolder(sm, sessionId), command), ok))
    .handle("terminal.command.stop", ({ sessionId, id }) => (opts.shell.stop(sessionId, id), ok))
    .handle("terminal.command.discard", ({ sessionId, id }) => (opts.shell.discard(sessionId, id), ok))
    .handle("terminal.command.state", ({ sessionId }) => opts.shell.state(sessionId));
}
