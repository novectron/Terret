import { folderKey } from "@terret/platform";
import type { CodeReview } from "@terret/protocol";
import type { ReviewStartParams, ThreadResumeParams, ThreadResumeResponse, TurnStartParams } from "./generated/protocol.ts";
import { type CodexRpc } from "./rpc.ts";

export const reviewTargets = ["uncommittedChanges", "baseBranch", "commit", "custom"] as const;
export type ReviewTarget = Extract<CodeReview["target"], { type: typeof reviewTargets[number] }>;

export async function prepareReview(rpc: CodexRpc, params: TurnStartParams, target: ReviewTarget, config: () => Promise<ThreadResumeParams["config"]>,
  check: (resumed: ThreadResumeResponse) => void): Promise<ReviewStartParams> {
  const { threadId, model, effort, approvalPolicy, approvalsReviewer, sandboxPolicy, collaborationMode, serviceTier, summary } = params;
  // A former team member may still have a task checkout granted. review/start cannot reset those roots itself.
  const roots = params.runtimeWorkspaceRoots;
  if (roots) {
    const resumed = await rpc.call("thread/resume", {
      threadId, runtimeWorkspaceRoots: roots, excludeTurns: true, config: await config(),
    });
    const actual = resumed.runtimeWorkspaceRoots.map(folderKey);
    if (actual.length !== roots.length || !roots.every(root => actual.includes(folderKey(root)))) {
      throw new Error("Codex could not apply the session's workspace folders before review.");
    }
    check(resumed);
  }
  // review/start inherits the thread settings. Apply pending choices, especially a more restrictive sandbox.
  const settings = { model, effort, approvalPolicy, approvalsReviewer, sandboxPolicy, collaborationMode, serviceTier, summary };
  if (Object.values(settings).some(v => v !== undefined)) {
    await rpc.call("thread/settings/update", { threadId, ...settings });
  }
  return {
    threadId, target: target.type === "commit" ? { ...target, title: null } : target,
  };
}
