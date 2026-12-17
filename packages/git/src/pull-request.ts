import { execFile } from "node:child_process";
import { nativeExecutable } from "@terret/platform";
import type { ParamsOf, ResultOf } from "@terret/protocol";
import { git, isLiteralBranchName } from "./git.ts";
import { githubTarget } from "./remote.ts";

type Checkout = ParamsOf<"git.pullRequest">;
type Run = (cwd: string, args: string[], body?: string) => Promise<string>;

const runGh: Run = async (cwd, args, body) => {
  const gh = nativeExecutable("gh");
  if (!gh) throw new Error("Install GitHub CLI and sign in with gh auth login in Terminal.");
  return new Promise((resolve, reject) => {
    const child = execFile(gh, args, { cwd, timeout: 20000, windowsHide: true,
      env: { ...process.env, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" } }, (error, stdout) => {
      if (error) reject(new Error("GitHub CLI could not confirm the result. Check gh auth status and refresh before retrying."));
      else resolve(stdout.trim());
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end(body);
  });
};

function parseResponse(data: string) {
  try { return JSON.parse(data); }
  catch { throw new Error("GitHub returned an unexpected response."); }
}

function parseLink(repository: string, url: unknown) {
  const prefix = repository + "/pull/";
  if (typeof url !== "string" || !url.startsWith(prefix) || !/^[1-9]\d*$/.test(url.slice(prefix.length)))
    throw new Error("GitHub did not confirm a pull request in this repository.");
  return { url, number: Number(url.slice(prefix.length)) };
}

async function existing(cwd: string, repository: string, branch: string, run: Run) {
  const rows = parseResponse(await run(cwd, ["pr", "list", "--repo", repository, "--state", "open", "--head", branch,
    "--json", "url,isCrossRepository,headRefName"]));
  if (!Array.isArray(rows)) throw new Error("Could not check existing pull requests.");
  const match = rows.find(row => row?.isCrossRepository === false && row.headRefName === branch);
  return match ? parseLink(repository, match.url) : null;
}

async function template(cwd: string, head: string) {
  const paths = (await git(cwd, ["ls-tree", "-r", "--name-only", "-z", head])).split("\0");
  const path = paths.find(p => /^(?:(?:\.github|docs)\/)?pull_request_template\.md$/i.test(p));
  if (!path || Number(await git(cwd, ["cat-file", "-s", head + ":" + path])) > 65536) return "";
  return git(cwd, ["show", head + ":" + path]);
}

export async function pullRequestInfo(cwd: string, checkout: Checkout, run = runGh): Promise<ResultOf<"git.pullRequest">> {
  const repository = await githubTarget(cwd, checkout);
  const [repo, pr, subject, body] = await Promise.all([
    run(cwd, ["repo", "view", repository, "--json", "defaultBranchRef"]),
    existing(cwd, repository, checkout.destination, run),
    git(cwd, ["log", "-1", "--format=%s", checkout.head]),
    template(cwd, checkout.head),
  ]);
  const base = parseResponse(repo)?.defaultBranchRef?.name;
  if (typeof base !== "string" || !base) throw new Error("GitHub did not report a default branch.");
  return { repository, base, title: subject.trim().slice(0, 256), body, existing: pr };
}

export async function createPullRequest(cwd: string, request: ParamsOf<"git.createPullRequest">, run = runGh) {
  const repository = await githubTarget(cwd, request);
  if (repository !== request.repository || request.base === request.destination || !await isLiteralBranchName(cwd, request.base))
    throw new Error("Choose another base branch in the selected repository.");
  const pr = await existing(cwd, repository, request.destination, run);
  if (pr) return pr;
  const published = (await git(cwd, ["ls-remote", "--heads", "--", request.remote, "refs/heads/" + request.destination])).split("\t")[0];
  if (published !== request.head) throw new Error("Push the current commit before creating a pull request.");
  await githubTarget(cwd, request);
  const url = await run(cwd, ["pr", "create", "--repo", repository, "--head", request.destination, "--base", request.base,
    "--title", request.title, "--body-file", "-", ...(request.draft ? ["--draft"] : [])], request.body);
  return parseLink(repository, url);
}
