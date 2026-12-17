import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { nativeExecutable } from "@terret/platform";
import { PullRequestRepository } from "@terret/protocol";

export async function pullRequestRepository(cwd: string) {
  const gh = nativeExecutable("gh");
  if (!gh) return;
  try {
    const { stdout } = await promisify(execFile)(gh, ["repo", "view", "--json", "url"],
      { cwd, windowsHide: true, timeout: 8000, env: { ...process.env, GH_PROMPT_DISABLED: "1" } });
    return PullRequestRepository.safeParse(JSON.parse(stdout).url).data;
  } catch { return; }
}
