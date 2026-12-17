import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { folderKey } from "@terret/platform";
import { ScriptName, type ProjectScripts, type TerminalLaunch } from "@terret/protocol";
import { readBoundedFile } from "./local-file.ts";
import { trustedProject } from "./projects.ts";
import { sessionFile } from "./session-file.ts";
import { terminalFolder } from "./session-transcript.ts";
import type { Router } from "./router.ts";
import type { SessionCore } from "./session-core.ts";

export async function suggestedScripts(root: string) {
  const suggestions: ProjectScripts = {};
  try {
    const { path, info } = await sessionFile(root, "package.json");
    if (info.size > 1024n * 1024n) return suggestions;
    const bytes = await readBoundedFile(path, info, "Manifest changed", () => Number(info.size), true);
    const manifest = JSON.parse(bytes.toString("utf8"));
    const manager = manifest?.packageManager ?? "npm";
    if (typeof manager !== "string") return suggestions;
    // Only suggest fixed commands. Never interpolate project-controlled shell text.
    const tool = /^(npm|pnpm|yarn|bun)(?:@|$)/.exec(manager)?.[1];
    if (!tool) return suggestions;
    for (const name of ScriptName.options) {
      if (typeof manifest.scripts?.[name] === "string")
        suggestions[name] = name === "test" && tool === "npm" ? "npm test" : tool + " run " + name;
    }
  } catch { /* A manifest is optional. */ }
  return suggestions;
}

export function projectScript(core: SessionCore, launch: Extract<TerminalLaunch, { purpose: "script" }>) {
  const { sessionId, projectId, name } = launch;
  const project = trustedProject(core, projectId);
  if (sessionId && core.entry(sessionId).summary.projectId !== projectId) throw new Error("The project changed.");
  const folder = sessionId ? terminalFolder(core, sessionId) : project.path;
  const cwd = realpathSync.native(folder);
  if (folderKey(cwd) !== folderKey(folder)) throw new Error("The project folder changed.");
  const command = core.repos.projects.scripts(projectId)[name];
  if (!command) throw new Error("Configure this project script first.");
  const key = "script:" + name + ":" + createHash("sha256").update(folderKey(cwd)).digest("hex");
  return { key, cwd, command };
}

export function registerScriptRoutes(router: Router, core: SessionCore) {
  router.handle("project.scripts", async ({ projectId }) => {
    const suggested = await suggestedScripts(trustedProject(core, projectId).path);
    return { suggested, saved: core.repos.projects.scripts(projectId) };
  }).handle("project.setScripts", ({ projectId, scripts }) => {
    trustedProject(core, projectId);
    core.repos.projects.setScripts(projectId, scripts);
    core.notifyAll("project.scriptsChanged", { projectId });
    return scripts;
  });
}
