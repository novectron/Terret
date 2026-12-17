import { createPullRequest, pullRequestInfo, remoteFailure, remoteStatus, syncBranch } from "@terret/git";
import { ErrorCode, Methods, RpcError, type ParamsOf } from "@terret/protocol";
import { fileFolder } from "./session-transcript.ts";
import { checkoutPeers } from "./session-removal.ts";
import { withHistoryAction } from "./session-lifecycle.ts";
import type { Router } from "./router.ts";
import type { SessionCore } from "./session-core.ts";

export function registerGitRoutes(router: Router, core: SessionCore) {
  async function checkout<T>(p: ParamsOf<"git.status">, write: boolean,
    run: (cwd: string, idle: () => void) => Promise<T>) {
    const entry = core.entry(p.sessionId);
    const cwd = fileFolder(core, p.sessionId);
    try {
      return await core.checkpoints.inRepo(cwd, async info => {
        const idle = () => {
          if (cwd !== fileFolder(core, p.sessionId) || core.isBusy(entry, "location") || entry.summary.archived ||
            entry.summary.nativeGone || entry.goingOffline || core.repos.teams.getTeamMember(p.sessionId))
            throw new RpcError(ErrorCode.Conflict, "Choose an idle session in the same checkout and refresh Changes.");
        };
        if (!write) return run(cwd, idle);
        idle();
        return withHistoryAction(core, entry, "commit", () => run(cwd, () => {
          idle();
          if (checkoutPeers(core, entry, info.root).some(peer => core.isBusy(peer, "location") || peer.historyAction || peer.goingOffline))
            throw new RpcError(ErrorCode.Conflict, "Wait for other sessions using this checkout to finish.");
        }));
      }, write);
    } catch (error) { throw remoteFailure(error); }
  }
  async function required<T>(operation: Promise<T | null>) {
    const result = await operation;
    if (!result) throw new RpcError(ErrorCode.Conflict, "The checkout is no longer available.");
    return result;
  }
  router.handle("git.status", async p => Methods["git.status"].result.parse(await checkout(p, false, cwd => remoteStatus(cwd, p.remote))))
    .handle("git.pullRequest", async p => Methods["git.pullRequest"].result.parse(await required(checkout(p, false, cwd => pullRequestInfo(cwd, p)))))
    .handle("git.createPullRequest", async p => Methods["git.createPullRequest"].result.parse(await required(checkout(p, true, cwd => createPullRequest(cwd, p)))));
  for (const action of ["fetch", "pull", "push"] as const) {
    const method = `git.${action}` as const;
    router.handle(method, async p => Methods[method].result.parse(await required(checkout(p, true,
      (cwd, idle) => syncBranch(cwd, action, p, idle)))));
  }
}
