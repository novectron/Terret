import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { git } from "@terret/git";
import { onTestFinished } from "vitest";

/** A sibling under the user's home avoids the sandbox's implicit writable temp directories. */
export async function siblingWorktree() {
  const root = realpathSync(mkdtempSync(join(homedir(), "terret-sibling-")));
  onTestFinished(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }));
  const project = join(root, "project");
  const task = join(root, "project.acf", "task-1");
  mkdirSync(join(project, "src"), { recursive: true });
  writeFileSync(join(project, "src", "seed.txt"), "old\n");
  await git(project, ["init", "-q", "-b", "main"]);
  await git(project, ["add", "--", "src/seed.txt"]);
  await git(project, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--no-gpg-sign", "-qm", "Seed"]);
  await git(project, ["worktree", "add", "--no-checkout", task, "-b", "sibling-task"]);
  await git(task, ["sparse-checkout", "set", "src"]);
  await git(task, ["checkout"]);
  return { project, task };
}
