import { insideFolder } from "@terret/platform";
import { instructionDirectory as directory, loadedInstructionFiles } from "@terret/harness-api";
import { lstatSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { listWorktrees } from "@terret/git";
import type { InstructionFile, InstructionSource } from "@terret/protocol";
import { configuredMemoryDirectory } from "./memory.ts";
import { claudeProjectName } from "./transcripts.ts";

export async function instructionFiles(cwd: string, home?: string, loaded?: InstructionSource[]): Promise<InstructionFile[]> {
  const root = resolve(home ?? (process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude")));
  const name = "CLAUDE.md";
  const edit = { timing: "Edits apply from the next session." };
  const files: InstructionFile[] = [
    { id: "user", scope: "User", path: join(root, name), label: name, edit: { ...edit, create: "with-parent" } },
    { id: "project", scope: "Project", path: join(cwd, name), label: name, edit: { ...edit, create: "file" } },
  ];
  for (const file of [
    { id: "project-config", scope: "Project", path: join(cwd, ".claude", name), label: ".claude/" + name, edit },
    { id: "local", scope: "Local", path: join(cwd, "CLAUDE.local.md"), label: "CLAUDE.local.md", edit },
  ] as const) {
    if (directory(dirname(file.path), true) && lstatSync(file.path, { throwIfNoEntry: false })?.isFile()) files.push(file);
  }

  const folder = await configuredMemoryDirectory(cwd) ?? await defaultMemoryDirectory(root, cwd);
  if (directory(folder, true)) listMemory(folder, "memory", files);
  return loadedInstructionFiles(files, loaded, root, cwd, (path, scope) => scope !== "Managed" &&
    /\.md$/i.test(path) && basename(path).toLowerCase() !== "skill.md" &&
    !/(?:^|[/\\])\.claude[/\\]agents[/\\]/i.test(path) &&
    !insideFolder(join(root, "agents"), path) ? edit : undefined);
}

function listMemory(folder: string, prefix: string, files: InstructionFile[]) {
  for (const entry of readdirSync(folder, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const path = join(folder, entry.name), id = prefix + "/" + entry.name;
    if (entry.isDirectory() && !entry.name.startsWith(".")) listMemory(path, id, files);
    else if (entry.isFile() && /\.md$/i.test(entry.name)) files.push({ id, scope: "Project memory", path, memory: true, label: id.slice("memory/".length),
      edit: { timing: entry.name === "MEMORY.md" ? "Edits apply from the next session."
        : "The agent sees edits the next time it reads this memory." } });
  }
}

async function defaultMemoryDirectory(root: string, cwd: string) {
  const override = process.env.CLAUDE_CONFIG_DIR && process.env.CLAUDE_CODE_PROJECT_DIR_NAME;
  if (override && !/[\\/:\0]/.test(override) && override !== "." && override !== "..") return join(root, "projects", override, "memory");
  const [main] = await listWorktrees(cwd);
  const project = main?.path ?? cwd;
  return join(root, "projects", claudeProjectName(project), "memory");
}

