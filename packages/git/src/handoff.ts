import { createHash } from "node:crypto";
import { constants, createReadStream, lstatSync, statSync } from "node:fs";
import { copyFile, link, mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { relativePath } from "@terret/platform";
import { git, repoInfo, type RepoInfo } from "./git.ts";
import { relativeGitPath } from "./scoped.ts";

/** Never follow a junction, including a parent supplied by a checkout hook. */
function regular(root: string, file: string) {
  if (relativeGitPath(root, root, file) !== file || file.endsWith("/")) throw new Error("Cannot transfer " + file);
  let path = root;
  for (const part of file.split("/")) {
    path = join(path, part);
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error("Cannot transfer a linked path: " + file);
  }
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw new Error("Cannot transfer a directory or special file: " + file);
  return stat;
}

async function contents(root: string, file: string) {
  const stat = regular(root, file);
  if (!stat) return null;
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(join(root, file))) hash.update(chunk);
  return (stat.mode & 0o111) + ":" + hash.digest("hex");
}

async function inventory(root: string, transferred?: Set<string>) {
  const info = await repoInfo(root);
  if (!info?.head || relativePath(root, info.root)) throw new Error("Choose a Git checkout with a commit.");
  if (["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply", "sequencer"].some(name => lstatSync(join(info.gitDir, name), { throwIfNoEntry: false }))) {
    throw new Error("Finish the Git operation in progress before moving changes.");
  }
  const entries = await git(root, ["ls-files", "-v", "--stage", "-z"]);
  for (const row of entries.split("\0").filter(Boolean)) {
    if (!/^H (?:100644|100755|120000) [a-f0-9]+ 0\t/.test(row)) {
      throw new Error("Cannot transfer submodules, unresolved conflicts or hidden index entries.");
    }
  }
  const status = await git(root, ["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all", "--ignored=traditional", "--ignore-submodules=none"]);
  const staged = await git(root, ["diff", "--cached", "--binary", "--full-index", "--no-renames", "--no-ext-diff", "--no-textconv", "--src-prefix=a/", "--dst-prefix=b/"]);
  // A setup command may generate additional untracked files in the new checkout.
  const rows = status.split("\0").filter(row => row && (!transferred || transferred.has(row.slice(3)) || !/^(?:!!|\?\?) /.test(row)));
  const hash = createHash("sha256").update(info.head).update(entries).update(staged).update(JSON.stringify(rows));
  const byName = new Map<string, { name: string; digest: string | null; ignored: boolean; changed: boolean; indexDeleted: boolean; trackedChange: boolean }>();
  const spellings = new Map<string, string>();
  for (const row of rows) {
    const name = row.slice(3);
    if (process.platform === "win32") {
      const key = name.toLowerCase();
      if (spellings.has(key) && spellings.get(key) !== name) throw new Error("Cannot transfer paths that differ only in case: " + name);
      spellings.set(key, name);
    }
    const file = byName.get(name) ?? { name, digest: await contents(root, name), ignored: false, changed: false, indexDeleted: false, trackedChange: false };
    file.ignored ||= row.startsWith("!! ");
    file.changed ||= !row.startsWith("!! ");
    file.indexDeleted ||= row.startsWith("D");
    file.trackedChange ||= !/^(?:!!|\?\?) /.test(row);
    byName.set(name, file);
    hash.update(JSON.stringify([name, file.digest]));
  }
  return { info, files: [...byName.values()], staged, fingerprint: hash.digest("hex") };
}

export async function handoffPreview(root: string) {
  const { files, fingerprint, info } = await inventory(root);
  const ignored = files.filter(f => f.ignored);
  const changed = files.filter(f => f.changed);
  return { root, head: info.head!, sourceBranch: info.branch, gitDir: info.gitDir, count: changed.length, ignoredCount: ignored.length,
    changed: changed.slice(0, 50).map(f => f.name), ignored: ignored.slice(0, 50).map(f => f.name), fingerprint };
}

/** Cleanup renames originals and installs a Git index from the common directory. */
export function canRenameHandoffFiles({ root, gitDir, commonDir }: RepoInfo) {
  const device = statSync(commonDir, { bigint: true }).dev;
  return statSync(root, { bigint: true }).dev === device && statSync(gitDir, { bigint: true }).dev === device;
}

/** A hard link claims index.lock atomically and identifies it after a crash. */
export async function releaseHandoffLock(gitDir: string, owner: string) {
  const marker = join(gitDir, "terret-handoff-" + owner);
  const indexLock = join(gitDir, "index.lock");
  const mine = lstatSync(marker, { bigint: true, throwIfNoEntry: false });
  if (!mine) return;
  const lock = lstatSync(indexLock, { bigint: true, throwIfNoEntry: false });
  if (lock && lock.dev === mine.dev && lock.ino === mine.ino) await unlink(indexLock);
  await unlink(marker);
}

type Cleanup = { backup: string; owner: string; checkBackup(): void; beforeCleanup(): void; retainBackup(): void };

/** Keep originals until the destination, native conversation and durable association are ready. */
export async function transferChanges(root: string, target: string, expected: string, clean: Cleanup | undefined,
  prepare: () => Promise<void>, commit: () => void, expectedSource: Pick<RepoInfo, "gitDir" | "branch">) {
  const source = await inventory(root);
  const destination = await inventory(target);
  if (source.fingerprint !== expected || source.info.head !== destination.info.head ||
      source.info.commonDir !== destination.info.commonDir || source.info.gitDir === destination.info.gitDir ||
      source.info.gitDir !== expectedSource.gitDir || source.info.branch !== expectedSource.branch) {
    throw new Error("The checkout changed. Review the handoff again.");
  }
  const generated = new Map(destination.files.map(file => [file.name, file]));
  if (destination.staged || destination.files.some(f => f.trackedChange) ||
      source.files.some(f => generated.has(f.name) && generated.get(f.name)!.digest !== f.digest)) {
    throw new Error("Checkout setup changed a file needed for the transfer. Inspect the new worktree.");
  }
  const scratch = clean?.backup ?? "";
  const index = join(source.info.gitDir, "index");
  const backup = join(scratch, "original-index"), baseline = join(scratch, "clean-index");
  const journal: { name: string; saved?: string; digest: string | null; installed?: { ino: bigint; digest: string | null } }[] = [];
  const cleanupWarnings: string[] = [];
  let markerCreated = false, replacedIndex = false;
  try {
    if (clean) {
      clean.checkBackup();
      const marker = join(source.info.gitDir, "terret-handoff-" + clean.owner);
      await writeFile(marker, "", { flag: "wx" });
      markerCreated = true;
      await link(marker, index + ".lock");
      await copyFile(index, backup);
      await git(root, ["read-tree", source.info.head!], { env: { GIT_INDEX_FILE: baseline } });
      // A staged deletion can coexist with an ignored working file. Keep its deletion
      // staged in the source so Git cannot start treating the private file as tracked.
      const ignoredDeletions = source.files.filter(f => f.ignored && f.indexDeleted);
      if (ignoredDeletions.length) await git(root, ["update-index", "--force-remove", "-z", "--stdin"],
        { env: { GIT_INDEX_FILE: baseline }, input: ignoredDeletions.map(f => f.name + "\0").join("") });
    }
    const pristine = new Map<string, string>();
    for (const [i, file] of source.files.entries()) {
      if (generated.has(file.name)) continue;
      const out = join(target, file.name);
      if (regular(target, file.name)) {
        if (clean && !file.ignored) {
          const original = join(scratch, "base-" + i);
          await copyFile(out, original);
          pristine.set(file.name, original);
        }
        await unlink(out);
      }
      if (file.digest !== null) {
        regular(root, file.name);
        await mkdir(dirname(out), { recursive: true });
        await copyFile(join(root, file.name), out, constants.COPYFILE_EXCL);
      }
    }
    if (source.staged) await git(target, ["apply", "--cached", "--binary", "--whitespace=nowarn", "-"], { input: source.staged });
    await prepare();
    const moved = await inventory(target, new Set(source.files.map(file => file.name)));
    const current = await inventory(root);
    if (moved.fingerprint !== expected || current.fingerprint !== expected ||
        moved.info.branch !== destination.info.branch || current.info.branch !== source.info.branch) {
      throw new Error("Files or staging changed during the handoff. Review the checkout again.");
    }
    if (clean) {
      clean.beforeCleanup();
      // Recovery can identify each original before the first name changes.
      await writeFile(join(scratch, "recovery.json"), JSON.stringify({ source: root, target, head: source.info.head,
        files: source.files.map((file, i) => ({ path: file.name, saved: !file.ignored && file.digest !== null ? "saved-" + i : null })) }, null, 2), { flush: true });
      for (const [i, file] of source.files.entries()) {
        if (file.ignored) continue; // Setup files belong in both checkouts.
        const path = join(root, file.name);
        const step: typeof journal[number] = { name: path, digest: file.digest };
        journal.push(step);
        regular(root, file.name);
        if (file.digest !== null) {
          const saved = "saved-" + i;
          await rename(path, join(scratch, saved));
          step.saved = saved;
          if (await contents(scratch, saved) !== file.digest) throw new Error("A source file changed: " + file.name);
        }
        const base = pristine.get(file.name);
        if (base) {
          await mkdir(dirname(path), { recursive: true });
          const digest = await contents(scratch, base.slice(scratch.length + 1));
          const ino = lstatSync(base, { bigint: true }).ino;
          await link(base, path);
          step.installed = { ino, digest };
          await unlink(base);
        }
      }
      await rename(baseline, index);
      replacedIndex = true;
    }
    for (const step of journal) {
      if (step.saved && await contents(scratch, step.saved) !== step.digest) throw new Error("A moved file was edited while cleaning the source.");
    }
    if (clean) {
      const verified = await inventory(target, new Set(source.files.map(f => f.name)));
      if (verified.fingerprint !== expected || verified.info.branch !== destination.info.branch ||
          verified.info.gitDir !== destination.info.gitDir || verified.info.commonDir !== destination.info.commonDir) {
        throw new Error("The destination changed during source cleanup.");
      }
    }
    commit();
    clean?.retainBackup();
  } catch (error) {
    const conflicts: string[] = [];
    if (replacedIndex) await rename(backup, index).catch(() => conflicts.push(index));
    for (const step of journal.reverse()) {
      try {
        if (step.installed) {
          const name = relativeGitPath(root, root, step.name);
          if (lstatSync(step.name, { bigint: true, throwIfNoEntry: false })?.ino !== step.installed.ino ||
              await contents(root, name) !== step.installed.digest) throw new Error("A file changed during rollback: " + name);
          await unlink(step.name);
        }
        if (step.saved) {
          await link(join(scratch, step.saved), step.name);
        }
      } catch { conflicts.push(step.name); }
    }
    if (conflicts.length) {
      clean?.retainBackup();
      throw new Error("Could not restore " + conflicts.join(", ") + ". Original files are in " + scratch + ". Verified worktree: " + target, { cause: error });
    }
    throw error;
  } finally {
    if (markerCreated) await releaseHandoffLock(source.info.gitDir, clean!.owner).catch(() => cleanupWarnings.push("Git index lock remains at " + index + ".lock"));
  }
  return cleanupWarnings.join(". ") || undefined;
}
