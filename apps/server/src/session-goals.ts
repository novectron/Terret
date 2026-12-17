import { isTeamMember } from "./session-membership.ts";
import { dirname } from "node:path";
import { resolveInputAttachments } from "@terret/store";
import { stopGuard } from "./session-dispatch.ts";
import * as dispatch from "./session-dispatch.ts";
import { BusyError, type HarnessSession } from "@terret/harness-api";
import { type ResultOf, ErrorCode, RpcError, type ParamsOf, DraftContent, type GoalPatch, type UserInput } from "@terret/protocol";
import type { ComposerShell } from "./composer-shell.ts";
import { titleFromFirstPrompt } from "./session-title.ts";
import type { Entry, SessionCore } from "./session-core.ts";
import * as registry from "./harness-registry.ts";
import * as projects from "./projects.ts";
import * as creation from "./session-create.ts";

/** A compensating pause belongs to the receipt, even after the submitting window closes. */
export class GoalJobs {
  readonly starting = new Map<string, Promise<ResultOf<"session.startWithGoal">>>();
  readonly repairing = new Map<string, Promise<void>>();
  timer?: NodeJS.Timeout;
  closing = false;

  recoverStops(core: SessionCore) { recoverGoalStops(core); }

  stop() {
    this.closing = true;
    clearTimeout(this.timer);
  }

  async settled() { await Promise.allSettled(this.repairing.values()); }
}

export function recoverGoalStops(core: SessionCore) {
  if (core.goals.closing || core.goals.timer || !core.repos.drafts.pendingGoalStops().length) return;
  core.goals.timer = setTimeout(() => {
    core.goals.timer = undefined;
    for (const { id } of core.repos.drafts.pendingGoalStops()) {
      if (core.goals.starting.has(id) || core.goals.repairing.has(id)) continue;
      const repair = repairGoalStop(core, id).catch(err => {
        core.log.warn("could not confirm stopped native goal", { id, err: String(err) });
      }).finally(() => core.goals.repairing.delete(id));
      core.goals.repairing.set(id, repair);
    }
    recoverGoalStops(core);
  }, 1000).unref();
}

export async function repairGoalStop(core: SessionCore, id: string) {
  const setup = core.repos.drafts.goalSetup(id);
  if (!setup?.nativeId || setup.activation !== "stop-pending") return;
  const entry = core.entry(setup.sessionId);
  if (isTeamMember(core, entry.summary.id) || entry.view?.cliAttached || entry.goingOffline) return;
  if (!entry.live || entry.live.needsRestart || !core.lifecycle.matchesConfig(entry, entry.live, false)) {
    if (!await registry.cliAvailable(core, entry.summary.harness)) return;
    await projects.requireAddedFolder(core, entry.summary.cwd);
  }
  if (core.goals.closing || core.repos.sessions.getSession(setup.sessionId)?.nativeId !== setup.nativeId) return;
  const live = await core.lifecycle.ensureLive(entry, false, entry.live?.needsRestart);
  if (core.goals.closing) return;
  await activateSetupGoal(core, id, setup.objective, setup.nativeId, live, () => true);
}

function goalReceiptId({ goal, target }: ParamsOf<"session.startWithGoal">) {
  // A staged objective can travel with the composer. Its native effects belong to its destination.
  return "sessionId" in target ? goal.id : JSON.stringify([goal.id, target.harness, target.projectId, target.workspace,
    target.worktree?.baseBranch, target.worktree?.branchName]);
}

export function startWithGoal(core: SessionCore, request: ParamsOf<"session.startWithGoal">, shell?: ComposerShell) {
  const { target } = request;
  const id = goalReceiptId(request);
  const previous = core.goals.starting.get(id);
  if (previous) return previous.then(result => {
    if ("sessionId" in target && result.session.id !== target.sessionId) throw new Error("This goal belongs to another session.");
    return result;
  });
  const starting = finishGoalSetup(core, request, id, shell).finally(() => core.goals.starting.delete(id));
  core.goals.starting.set(id, starting);
  return starting;
}

export async function finishGoalSetup(core: SessionCore, request: ParamsOf<"session.startWithGoal">, receiptId: string, shell?: ComposerShell) {
  await core.goals.repairing.get(receiptId);
  const { target, goal, input, content } = request;
  let setup = core.repos.drafts.goalSetup(receiptId);
  const retry = !!setup;
  if (!setup) {
    const record = (id: string) => core.repos.drafts.recordGoalSetup(receiptId, id, goal.objective, input,
      DraftContent.parse(content), request.commandOutputIds ?? [], goal.tokenBudget);
    if ("sessionId" in target) {
      const entry = core.entry(target.sessionId);
      if (!registry.harness(core, entry.summary.harness).goalPolicy?.stageFirstPrompt || !canUseGoals(core, entry) || core.repos.items.hasModelPrompt(target.sessionId))
        throw new Error("A first-prompt goal needs an empty session that supports first-prompt goals.");
      const prior = core.repos.drafts.sessionGoalId(target.sessionId);
      if (prior && core.goals.starting.has(prior)) throw new Error("The previous first prompt is still starting.");
      record(target.sessionId);
    } else {
      if (!registry.harness(core, target.harness).goalPolicy?.stageFirstPrompt) throw new Error("This CLI does not support first-prompt goal setup.");
      await creation.create(core, target.projectId, target.harness, target, { workspace: target.workspace, worktree: target.worktree, recordSetup: record });
    }
    setup = core.repos.drafts.goalSetup(receiptId)!;
  }
  if ("sessionId" in target && target.sessionId !== setup.sessionId) throw new Error("This goal belongs to another session.");
  const entry = core.entry(setup.sessionId);
  const { generation, current } = stopGuard(core.repos, setup.sessionId);
  const stopped = () => {
    const state = core.repos.drafts.goalActivation(receiptId);
    return state === "stopped" || state === "stop-pending";
  };
  let live: HarnessSession | undefined;
  let send: ((parts: UserInput) => Promise<void>) | undefined;
  if (!setup.sent || setup.activation !== "done" && setup.activation !== "stopped") {
    core.requireNativeHistory(setup.sessionId);
    if (entry.summary.archived || entry.view?.cliAttached || isTeamMember(core, setup.sessionId)) throw new Error("This session cannot start a thread goal.");
    live = await core.lifecycle.ensureLive(entry, false, entry.live?.needsRestart);
  }
  if (!setup.sent) {
    const adapter = live!;
    const staged = adapter.firstPromptGoal;
    if (!staged) throw new Error("This CLI version cannot start a thread goal.");
    const nativeId = adapter.handle().nativeId;
    // Commit the thread identity before either native effect, even if session.ready is still in the event pump.
    if (entry.summary.nativeId !== nativeId) core.repos.sessions.updateSession(setup.sessionId, { nativeId });
    // A restored store can predate even the send marker, while the CLI retains the turn.
    const delivered = retry && await staged.findTurn(goal.id);
    if (delivered) core.repos.drafts.goalWritten(receiptId, nativeId);
    if (!delivered) {
      const { sessionId, objective } = setup;
      const tokenBudget = setup.sending ? setup.tokenBudget : goal.tokenBudget ?? null;
      send = parts => dispatch.startNativeTurn(core, entry, generation, async (beforeDispatch, check) => {
        if (stopped()) throw new Error("The first prompt was stopped.");
        if (tokenBudget !== setup.tokenBudget) core.repos.drafts.setUnsentGoalBudget(receiptId, tokenBudget);
        await ensureSetupGoal(staged, objective, tokenBudget);
        core.repos.drafts.goalWritten(receiptId, nativeId);
        await core.checkpoints.send(sessionId, entry.summary.cwd, !core.isBusy(entry, "turn"), () => {
          check();
          if (stopped()) throw new Error("The first prompt was stopped.");
          core.repos.drafts.beginGoalSend(receiptId, parts, submitted, outputIds);
          return adapter.send(resolveInputAttachments(dirname(core.chatsDir), parts), { clientMessageId: goal.id, expectedNativeId: nativeId, beforeDispatch });
        });
      }, "goal-setup");
    }
  }
  // An attempted send owns its exact input and shell chips through a lost reply.
  const replay = setup.sending || !send;
  const submitted = replay ? setup.content : DraftContent.parse(content);
  const outputIds = replay ? setup.outputIds : request.commandOutputIds ?? [];
  const finish = async (parts: UserInput) => {
    const prompt = replay ? setup.input : parts;
    await send?.(prompt);
    if (!setup.sent) {
      core.repos.drafts.finishGoalSend(receiptId);
      titleFromFirstPrompt(core, entry, prompt);
    }
    core.repos.drafts.beginGoalActivation(receiptId);
    const activation = core.repos.drafts.goalActivation(receiptId);
    const activate = (wasStopped: () => boolean) =>
      activateSetupGoal(core, receiptId, setup.objective, core.repos.drafts.goalSetup(receiptId)?.nativeId, live, wasStopped);
    if (activation === "activating") {
      const wasStopped = () => stopped() || !current();
      try {
        await dispatch.startNativeTurn(core, entry, generation, (_beforeDispatch, check) => activate(() => {
          if (wasStopped()) return true;
          check();
          return false;
        }), "goal-setup");
      } catch (err) {
        if (!(err instanceof BusyError) || !wasStopped()) throw err;
        await activate(() => true);
      }
    } else if (activation === "stop-pending") await activate(() => true);
    return { session: core.publicSummary(entry), content: submitted };
  };
  if (!shell || !("sessionId" in target)) return finish(input);
  const ids = replay ? shell.state(target.sessionId).pending.filter(o => outputIds.includes(o.id)).map(o => o.id) : outputIds;
  return shell.withContext(target.sessionId, input, ids, finish);
}

async function ensureSetupGoal(
  staged: NonNullable<HarnessSession["firstPromptGoal"]>,
  objective: string,
  tokenBudget: number | null,
) {
  const current = await staged.read();
  const matches = (goal: Awaited<ReturnType<typeof staged.read>>) =>
    goal?.objective === objective && (goal.tokenBudget ?? null) === tokenBudget && goal.status === "paused";
  if (matches(current)) return;
  if (!matches(await staged.write({ objective, tokenBudget, status: "paused" }))) {
    throw new Error("Could not confirm the paused thread goal.");
  }
}

export async function activateSetupGoal(core: SessionCore, id: string, objective: string, nativeId: string | null | undefined,
  live: HarnessSession | undefined, stopped: () => boolean) {
  const staged = live?.firstPromptGoal;
  if (!staged) throw new Error("This CLI version cannot activate the thread goal.");
  if (live.handle().nativeId !== nativeId) throw new Error("The original native conversation is unavailable for goal activation.");
  let sawStop = false;
  const checkStop = () => {
    sawStop = stopped();
    return sawStop;
  };
  const pause = async () => {
    if ((await staged.write({ status: "paused" }))?.status !== "paused") {
      throw new Error("Could not confirm the stopped goal is paused.");
    }
  };
  if (checkStop()) await pause();
  else {
    const goal = await staged.read();
    if (checkStop()) await pause();
    else if (goal?.objective === objective && goal.status === "paused") {
      let activated;
      let recovered = false;
      try { activated = await staged.write({ status: "active" }); }
      catch (err) {
        if (checkStop()) {
          await pause();
          core.repos.drafts.finishGoalActivation(id);
          return;
        }
        const confirmed = await staged.read().catch(() => { throw err; });
        if (checkStop()) {
          await pause();
          core.repos.drafts.finishGoalActivation(id);
          return;
        }
        if (confirmed?.objective !== objective || confirmed.status === "paused") throw err;
        recovered = true;
      }
      if (!recovered) {
        if (checkStop()) await pause();
        else if (activated?.objective === objective && activated.status === "paused") {
          throw new Error("The CLI left the goal paused.");
        }
      }
    }
  }
  // Stop can arrive between the final check and durable completion.
  if (!sawStop && stopped()) await pause();
  core.repos.drafts.finishGoalActivation(id);
}

export function supportsGoals(core: SessionCore, entry: Entry) {
  return !!(entry.live?.updateGoal || core.harnesses.get(entry.summary.harness)?.readNativeGoal);
}

export function canUseGoals(core: SessionCore, entry: Entry) {
  const { id, harness } = entry.summary;
  return supportsGoals(core, entry) && core.isSolo(entry, true)
    && (!!core.harnesses.get(harness)?.goalPolicy || core.repos.items.hasModelPrompt(id));
}

export async function refreshDormantGoal(core: SessionCore, entry: Entry, nativeId: string, stillCurrent = () => true) {
  const canRead = () => !entry.live && !entry.starting && entry.summary.nativeId === nativeId && canUseGoals(core, entry) && stillCurrent();
  if (!canRead()) return;
  const goal = await registry.harness(core, entry.summary.harness).readNativeGoal?.(nativeId, entry.summary.cwd);
  if (canRead() && (goal !== undefined || entry.view?.goal !== undefined)) core.apply(entry, { type: "goal.updated", goal });
}

export async function updateGoal(core: SessionCore, sessionId: string, patch: GoalPatch | null) {
  const entry = core.entry(sessionId);
  const { generation } = stopGuard(core.repos, sessionId);
  const goalPolicy = registry.harness(core, entry.summary.harness).goalPolicy;
  const beforePrompt = !!goalPolicy;
  if (entry.view?.cliAttached) throw new RpcError(ErrorCode.Conflict, "Close the CLI before changing the goal.");
  if (goalPolicy?.stageFirstPrompt && !core.repos.items.hasModelPrompt(sessionId)) {
    throw new RpcError(ErrorCode.Conflict, "A direct goal update is unavailable before the first prompt. Set the goal in the draft.");
  }
  if (!canUseGoals(core, entry) || (!beforePrompt && core.view(entry).goal === undefined)) {
    throw new RpcError(ErrorCode.Conflict, "Goal is unavailable for this session.");
  }
  const checkBusy = () => {
    if (entry.historyAction === "commit") throw new BusyError();
    const pause = patch?.status === "paused" && patch.objective === undefined;
    const budget = patch?.tokenBudget !== undefined && patch.objective === undefined && patch.status === undefined;
    if (core.isBusy(entry) && !budget && !(pause && core.view(entry).nativeFollowUp)) throw new BusyError();
  };
  checkBusy();
  const live = await core.lifecycle.ensureLive(entry);
  checkBusy();
  if (!canUseGoals(core, entry) || !live.updateGoal) throw new RpcError(ErrorCode.Conflict, "Goal is unavailable for this session.");
  await dispatch.startNativeTurn(core, entry, generation, beforeDispatch => live.updateGoal!(patch, { beforeDispatch }));
  if (beforePrompt && patch?.objective) titleFromFirstPrompt(core, entry, [{ type: "text", text: patch.objective }]);
}
