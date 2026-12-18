import { CHATS_PROJECT_ID, type ParamsOf } from "@terret/protocol";
import { requireAddedFolder } from "./projects.ts";
import type { SessionCore } from "./session-core.ts";
import { create } from "./session-create.ts";
import { isTeamMember } from "./session-membership.ts";

export async function startChat(core: SessionCore, params: ParamsOf<"session.create">) {
  const { projectId, harness, draft, input, dispatchId, workspace, worktree, continuation: link } = params;
  if (!link) return create(core, projectId, harness, draft, { input, dispatchId, workspace, worktree });
  const { sourceId, requestId, cwd } = link;
  if (!input?.length || worktree || workspace === "worktree" || !projectId || projectId === CHATS_PROJECT_ID)
    throw new Error("Continue from a project chat with a message.");
  const { sessions, schedules } = core.repos;
  const previous = sessions.continuation(requestId);
  if (previous) {
    const entry = core.entry(previous);
    if (entry.summary.continuedFrom !== sourceId || entry.summary.harness !== harness || entry.summary.cwd !== cwd)
      throw new Error("The previous switch has a different destination.");
    if (!core.repos.queue.inputReceipt(previous, requestId) || entry.summary.status === "error")
      throw new Error("The destination was created. Open it to check delivery before retrying.");
    return core.publicSummary(entry);
  }
  const source = core.entry(sourceId);
  const check = () => {
    const s = source.summary;
    if (core.entries.get(sourceId) !== source || s.projectId !== projectId || s.cwd !== cwd || s.archived ||
        isTeamMember(core, sourceId) || source.goingOffline || source.view?.cliAttached || source.starting ||
        core.isBusy(source, "turn") || core.turnQueue.isSending(sourceId) || core.turnQueue.hasReservedTurn(sourceId) ||
        s.rateLimitResetAt !== link.reset || s.limitResumeAt !== link.held ||
        schedules.running().some(run => run.sessionId === sourceId))
      throw new Error("The source chat changed or is working. Reopen the switch to review it.");
    const pending = schedules.list().filter(s => "sessionId" in s.target && s.target.sessionId === sourceId && !s.paused && s.nextDue !== null);
    if (pending.length !== link.schedules.length || pending.some(s => s.nextDue! <= Date.now() ||
        !link.schedules.some(v => v.id === s.id && v.nextDue === s.nextDue && v.title === s.title)))
      throw new Error("Scheduled work changed. Reopen the switch to review it.");
    return pending;
  };
  check();
  await requireAddedFolder(core, cwd);
  const limited = link.reset !== 0 || link.held !== null;
  return create(core, projectId, harness, draft, {
    input, dispatchId: requestId, share: { cwd, sharedWorktree: source.summary.worktree ?? source.summary.sharedWorktree },
    recordSetup(id) {
      const pending = check();
      sessions.recordContinuation(id, sourceId, requestId);
      if (limited) sessions.updateSession(sourceId, { autoResume: false });
      for (const s of pending) if (link.schedules.some(v => v.id === s.id && v.pause)) schedules.save(s.id, s, s.nextDue, true);
    },
    afterSetup() {
      if (limited) core.updateSummary(source, { autoResume: false }, false, false);
    },
  });
}
