import { insideFolder } from "@terret/platform";
import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { instructionDirectory, loadedInstructionFiles } from "@terret/harness-api";
import type { InstructionFile, InstructionSource } from "@terret/protocol";

export function instructionFiles(cwd: string, home?: string, loaded?: InstructionSource[]): InstructionFile[] {
  const root = resolve(home ?? (process.env.CODEX_HOME || join(homedir(), ".codex")));
  const file = (dir: string) => {
    const override = join(dir, "AGENTS.override.md");
    return instructionDirectory(dir, true) && lstatSync(override, { throwIfNoEntry: false })?.isFile()
      ? override : join(dir, "AGENTS.md");
  };
  const user = file(root), project = file(cwd);
  const edit = { timing: "Edits apply from the next session." };
  return loadedInstructionFiles([
    { id: "user", scope: "User", path: user, label: basename(user), edit: { ...edit, create: "with-parent" } },
    { id: "project", scope: "Project", path: project, label: basename(project), edit: { ...edit, create: "file" } },
  ], loaded, root, cwd, path => /\.md$/i.test(path) && basename(path).toLowerCase() !== "skill.md" &&
    !insideFolder(join(root, "agents"), path) ? edit : undefined);
}
