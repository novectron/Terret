import { isTeamMember } from "./session-membership.ts";
import { pullRequestRepository } from "@terret/git";
import { BusyError } from "@terret/harness-api";
import { ErrorCode, RpcError, type CodeReview } from "@terret/protocol";
import type { SessionCore } from "./session-core.ts";
import * as sessionRateLimit from "./session-rate-limit.ts";
import * as registry from "./harness-registry.ts";
import { diffBases } from "./session-checkpoints.ts";
import { startNativeTurn, stopGuard } from "./session-dispatch.ts";

export async function retryGuardianDenial(core: SessionCore, sessionId: string, actionId: string) {
  const entry = core.entry(sessionId);
  if (isTeamMember(core, sessionId) || entry.summary.archived || !entry.live?.retryGuardianDenial)
    throw new Error("This action is no longer available to retry.");
  const item = core.view(entry).items.find(item => item.kind === "notice" && item.guardianRetry?.actionId === actionId);
  if (item?.kind !== "notice" || !item.guardianRetry || item.guardianRetry.state !== "available")
    throw new Error("This review is no longer available to retry.");
  const live = entry.live;
  const guardianRetry = { ...item.guardianRetry, state: "used" as const };
  await startNativeTurn(core, entry, core.repos.sessions.stopGeneration(sessionId), async (_beforeDispatch, check) => {
    await live.retryGuardianDenial!(actionId, () => {
      check();
      core.apply(entry, { type: "item.updated", item: { ...item, guardianRetry } });
    });
  });
}

export async function review(core: SessionCore, sessionId: string, review: CodeReview): Promise<void> {
  const entry = core.entry(sessionId);
  const { generation, current } = stopGuard(core.repos, sessionId);
  const check = () => {
    core.requireNativeHistory(sessionId);
    if (review.harness !== entry.summary.harness || isTeamMember(core, entry.summary.id) || entry.summary.archived ||
        entry.goingOffline || entry.view?.cliAttached) throw new RpcError(ErrorCode.Conflict, "Code review is unavailable in this session.");
    if (entry.historyAction || sessionRateLimit.inputDeferred(core, entry) || core.isBusy(entry, "turn")) throw new BusyError();
  };
  check();
  const adapter = registry.harness(core, entry.summary.harness);
  if (review.target.type === "pullRequest") {
    const cwd = entry.summary.cwd;
    const options = (await adapter.catalog(cwd)).prReview;
    check();
    if (entry.summary.cwd !== cwd) throw new Error("The checkout changed. Open the review again.");
    if (!options || options.repository.toLowerCase() !== review.target.repository.toLowerCase() ||
        review.target.fix && !options.fix || review.target.comment && !options.comment) {
      throw new Error("This PR review option is unavailable for this checkout.");
    }
  }
  if (review.target.type === "baseBranch") {
    const bases = await diffBases(core, sessionId);
    if (!bases?.refs.includes(review.target.branch)) throw new RpcError(ErrorCode.Conflict, "The base branch no longer exists. Choose a branch from the list.");
  }
  await startNativeTurn(core, entry, generation, async (beforeDispatch, checkDispatch) => {
    const live = await core.lifecycle.ensureLive(entry);
    const cwd = entry.summary.cwd;
    await core.checkpoints.send(sessionId, cwd, true, async () => {
      check();
      if (live !== entry.live || !live.review) throw new RpcError(ErrorCode.Conflict, "Code review is unavailable in this session.");
      if (review.target.type === "pullRequest") {
        const repository = await pullRequestRepository(cwd);
        if (repository?.toLowerCase() !== review.target.repository.toLowerCase() || entry.summary.cwd !== cwd) {
          throw new RpcError(ErrorCode.Conflict, "The pull request repository changed. Reopen Review and check the target.");
        }
        check();
        if (live !== entry.live) throw new RpcError(ErrorCode.Conflict, "Code review is unavailable in this session.");
      }
      checkDispatch();
      const { turnId } = await live.review(review, { beforeDispatch });
      if (turnId && entry.summary.delegatedBy && current()) {
        core.repos.delegation.startResult(sessionId, turnId);
      }
      return { turnId };
    });
  });
}
