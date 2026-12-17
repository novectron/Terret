import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { ParamsOf, ResultOf } from "@terret/protocol";
import { currentBranch, git, GitError, isLiteralBranchName, repoInfo, resolveCommit } from "./git.ts";

type Checkout = ParamsOf<"git.push">;
export type RemoteStatus = NonNullable<ResultOf<"git.status">>;
const lines = (value: string) => value.split(/\r?\n/).filter(Boolean);

export function githubRepository(url: string) {
  const match = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec(url);
  return match ? "https://github.com/" + match[1] : null;
}

async function destinationInfo(cwd: string, remote: string) {
  const [fetch, push, mirror] = await Promise.all([
    git(cwd, ["remote", "get-url", "--all", "--", remote]),
    git(cwd, ["remote", "get-url", "--push", "--all", "--", remote]),
    git(cwd, ["config", "--bool", "--get", "remote." + remote + ".mirror"], { allowFail: true }),
  ]);
  if (lines(fetch).length !== 1 || lines(push).length !== 1 || mirror.trim() === "true")
    throw new Error("Use a single, non-mirror remote for this action.");
  const repository = githubRepository(push.trim());
  return {
    targetId: createHash("sha256").update(JSON.stringify([fetch, push])).digest("hex"),
    repository: repository && repository === githubRepository(fetch.trim()) ? repository : null,
  };
}

export async function remoteStatus(cwd: string, requested?: string): Promise<RemoteStatus | null> {
  const info = await repoInfo(cwd);
  if (!info) return null;
  const branch = await currentBranch(cwd) || null;
  const [names, upstream] = await Promise.all([
    git(cwd, ["remote"]),
    branch ? git(cwd, ["for-each-ref", "--format=%(upstream:remotename)%09%(upstream:remoteref)", "--", "refs/heads/" + branch]) : "",
  ]);
  const remotes = lines(names).filter(r => !r.startsWith("-"));
  const [name, ref] = upstream.trimEnd().split("\t");
  const tracked = name && remotes.includes(name) && ref?.startsWith("refs/heads/") ? name : null;
  if (requested && !remotes.includes(requested)) throw new Error("This remote changed. Refresh Changes.");
  const remote = requested ?? tracked ?? (remotes.includes("origin") ? "origin" : remotes[0] ?? null);
  const tracks = !!remote && remote === tracked;
  const destination = tracks ? ref!.slice(11) : branch;
  const target = remote ? await destinationInfo(cwd, remote) : null;
  const tip = remote && destination && await resolveCommit(cwd, "refs/remotes/" + remote + "/" + destination);
  let ahead = null, behind = null;
  if (tip && info.head) {
    const counts = await git(cwd, ["rev-list", "--left-right", "--count", info.head + "..." + tip]);
    const [left, right] = counts.trim().split(/\s+/);
    ahead = Number(left);
    behind = Number(right);
  }
  return { branch, head: info.head, remotes, remote, tracks, destination, targetId: target?.targetId ?? null,
    published: !!tip && tip === info.head, ahead, behind, github: !!target?.repository };
}

export async function confirmCheckout(cwd: string, expected: Checkout) {
  const status = await remoteStatus(cwd, expected.remote);
  if (!status || status.branch !== expected.branch || status.head !== expected.head || status.targetId !== expected.targetId ||
      status.destination !== expected.destination || !await isLiteralBranchName(cwd, expected.destination))
    throw new Error("The checkout or remote changed. Refresh Changes and try again.");
  return status;
}

export async function githubTarget(cwd: string, expected: Checkout) {
  const status = await confirmCheckout(cwd, expected);
  const { repository, targetId } = await destinationInfo(cwd, expected.remote);
  if (!repository || targetId !== status.targetId) throw new Error("Choose a GitHub remote.");
  return repository;
}

async function requireClean(cwd: string) {
  const info = await repoInfo(cwd);
  if (!info || ["MERGE_HEAD", "REBASE_HEAD", "rebase-merge", "rebase-apply", "CHERRY_PICK_HEAD", "REVERT_HEAD", "sequencer"]
    .some(name => existsSync(join(info.gitDir, name)))) throw new Error("Finish the current Git operation before pulling.");
  if (await git(info.root, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none"]))
    throw new Error("Commit or move local changes and untracked files before pulling.");
}

export async function syncBranch(cwd: string, action: "push" | "pull" | "fetch", expected: Checkout, requireIdle: () => void) {
  const { remote, branch, destination, head } = expected;
  const status = await confirmCheckout(cwd, expected);
  requireIdle();
  if (action === "push") {
    const upstream = await git(cwd, ["config", "--get", "branch." + branch + ".remote"], { allowFail: true });
    // Use the reviewed object id so a concurrent external commit cannot be published.
    await git(cwd, ["push", "--no-follow-tags", "--recurse-submodules=no", "--", remote, head + ":refs/heads/" + destination]);
    if (!upstream.trim() && await currentBranch(cwd) === branch)
      await git(cwd, ["branch", "--set-upstream-to=refs/remotes/" + remote + "/" + destination, "--", branch]);
  } else if (action === "fetch") {
    await git(cwd, ["fetch", "--no-tags", "--no-recurse-submodules", "--", remote]);
  } else {
    if (!status.tracks) throw new Error("Choose the branch’s upstream remote before pulling.");
    await requireClean(cwd);
    const tracking = "refs/remotes/" + remote + "/" + destination;
    await git(cwd, ["fetch", "--no-tags", "--no-recurse-submodules", "--", remote, "refs/heads/" + destination + ":" + tracking]);
    const tip = await resolveCommit(cwd, tracking);
    if (!tip) throw new Error("The upstream branch is unavailable.");
    await requireClean(cwd);
    await confirmCheckout(cwd, expected);
    requireIdle();
    await git(cwd, ["merge", "--ff-only", "--no-autostash", "--no-overwrite-ignore", "--no-edit", tip]);
  }
  return (await remoteStatus(cwd, remote))!;
}

/** Remote URLs and hook output may include private data. Never pass Git stderr to RPC or logs. */
export function remoteFailure(error: unknown) {
  if (!(error instanceof GitError)) return error;
  if (/fast-forward|non-fast-forward|fetch first|divergent/i.test(error.stderr))
    return new Error("The branches have diverged or the remote is ahead. Fetch and reconcile them in Terminal.");
  if (/overwritten|local changes/i.test(error.stderr)) return new Error("Pull would overwrite local files. Move them first.");
  if (/authenticat|permission denied|credentials/i.test(error.stderr)) return new Error("Check Git sign-in and repository permissions in Terminal.");
  return new Error("Git could not complete the operation. Refresh Changes and check the remote in Terminal.");
}
