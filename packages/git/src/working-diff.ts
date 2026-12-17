import type { WorkingDiffTarget } from "@terret/protocol";
import { GitError, captureWorkingTrees, diffPreview, git, withScratchIndex } from "./git.ts";

async function branchRefs(cwd: string) {
  const output = await git(cwd, ["for-each-ref", "--sort=refname", "--format=%(HEAD)%09%(refname)%09%(symref)%09%(objectname)", "refs/heads", "refs/remotes"]);
  return output.split(/\r?\n/).filter(Boolean).map(line => {
    const [head, ref, target, commit] = line.split("\t");
    return { ref: ref!, current: head === "*", target, commit: commit! };
  });
}

const isRemoteSymref = ({ target, ref }: { target?: string; ref: string }) =>
  !!target && ref.startsWith("refs/remotes/");

/** Full refs keep a local origin/main distinct from the remote-tracking branch of the same name. */
export async function worktreeBranches(cwd: string) {
  return (await branchRefs(cwd)).filter(b => !isRemoteSymref(b))
    .sort((a, b) => Number(b.current) - Number(a.current));
}

export async function diffBases(cwd: string) {
  const all = await branchRefs(cwd);
  const refs = all.filter(b => !isRemoteSymref(b)).map(b => b.ref);
  const remoteHeads = all.filter(b => isRemoteSymref(b) && b.ref.endsWith("/HEAD"));
  const configured = (await git(cwd, ["config", "--get", "init.defaultBranch"], { allowFail: true })).trim();
  const candidates = [remoteHeads.find(b => b.ref === "refs/remotes/origin/HEAD")?.target,
    ...remoteHeads.map(b => b.target), "refs/heads/" + configured, "refs/heads/main", "refs/heads/master",
    all.find(b => b.current)?.ref, refs[0]];
  const checkedOut = !!(await git(cwd, ["symbolic-ref", "--quiet", "HEAD"], { allowFail: true }));
  return { refs, checkedOut, defaultRef: candidates.find(ref => ref && refs.includes(ref)) ?? null };
}

/** Stage the working files into a private index. The comparison includes untracked files and detects moves. */
export async function diffWorkingTree(cwd: string, target: WorkingDiffTarget) {
  return withScratchIndex(cwd, async (info, env) => {
    const root = info.root;
    let from: string | undefined;
    if (target.kind === "base") {
      const base = (await worktreeBranches(root)).find(b => b.ref === target.ref);
      if (!base) throw new GitError(["diff"], "The base branch no longer exists. Choose another branch.");
      from = info.head ? (await git(root, ["merge-base", info.head, base.commit], { allowFail: true })).trim() : "";
      if (!from) throw new GitError(["merge-base"], "The checkout and base branch have no common commit.");
    }
    const { staged, tree } = await captureWorkingTrees(info, env, target.kind);
    return diffPreview(root, from ?? staged, tree, root, env);
  }, true);
}
