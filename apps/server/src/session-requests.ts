import { activeTeam, isTeamMember } from "./session-membership.ts";
import { RequestNotPendingError } from "@terret/harness-api";
import { ErrorCode, RpcError, hasSecretQuestion, type QuestionAnswers, type QuestionItem, type RequestResponse } from "@terret/protocol";
import type { SessionCore } from "./session-core.ts";
import { questionInput } from "./session-questions.ts";
import * as sessionRateLimit from "./session-rate-limit.ts";
import { send } from "./session-input.ts";
import { startNativeTurn, stopGuard } from "./session-dispatch.ts";

export async function answerQuestion(core: SessionCore, sessionId: string, itemId: string, answers: QuestionAnswers): Promise<void> {
  const entry = core.entry(sessionId);
  const { generation, current } = stopGuard(core.repos, sessionId);
  const find = () => core.view(entry).items.find((i): i is QuestionItem => i.kind === "question" && i.id === itemId);
  const item = find();
  if (!item) throw new RpcError(ErrorCode.NotFound, "Unknown question");
  // A secret answer goes only to the CLI request waiting for it: never as chat text or through the queue.
  const secret = hasSecretQuestion(item.questions);
  if (secret && !item.requestId) throw new RpcError(ErrorCode.InvalidParams, "This question can be answered only while the CLI is waiting for it.");
  const save = (updated: QuestionItem) => core.apply(entry, { type: "item.updated", item: updated });
  if (item.delivery !== "open") {
    if (item.delivery === "closed" && !item.answers && !secret) save({ ...item, answers });
    return;
  }
  const input = questionInput(item, answers);
  const submitted = { ...item, answers, detail: undefined };
  save({ ...submitted, delivery: "sending" });
  try {
    core.requireNativeHistory(sessionId);
    if (entry.goingOffline || core.turnQueue.isStoppingSolo(sessionId)) throw new Error("The session is closing.");
    if (entry.summary.archived) throw new Error("Unarchive this session to send the answer.");
    if (isTeamMember(core, entry.summary.id)) throw new Error("This session cannot receive the answer.");
    const delivered = await startNativeTurn(core, entry, generation, async (_beforeDispatch, check) => {
      return item.requestId ? entry.live?.answerQuestion?.(item, answers, input) : entry.live?.answerQuestion?.(item, answers, input, check);
    });
    if (core.entries.get(sessionId) !== entry || find()?.delivery !== "sending") return;
    if (!current()) throw new RequestNotPendingError(item.requestId ?? item.id);
    if (delivered) {
      save({ ...submitted, delivery: "answered" });
      return;
    }
    if (secret) throw new RequestNotPendingError(item.requestId!);
    await core.turnQueue.enqueue(sessionId, { origin: "private", input, limitDeferred: sessionRateLimit.inputDeferred(core, entry),
      recorded: queueId => save({ ...submitted, delivery: "queued", queueId }) });
  } catch (err) {
    if (core.entries.get(sessionId) !== entry) return;
    const latest = find();
    if (latest?.delivery !== "sending" && latest?.delivery !== "queued") return;
    save({ ...submitted, delivery: entry.summary.nativeGone || !current() || err instanceof RequestNotPendingError ? "closed" : "open",
      detail: err instanceof Error ? err.message : "The answer could not be delivered." });
  }
}

export async function respond(core: SessionCore, sessionId: string, requestId: string, response: RequestResponse): Promise<void> {
  const entry = core.entry(sessionId);
  core.requireNativeHistory(sessionId);
  const team = activeTeam(core, entry) && core.teamsEnabled();
  if (!entry.live) throw new RpcError(team ? ErrorCode.RequestNotPending : ErrorCode.Conflict, "The session is not running; the request has expired");
  const request = core.view(entry).requests.find(r => r.id === requestId);
  let receipt;
  try {
    if (!request) throw new RequestNotPendingError(requestId);
    receipt = await entry.live.respond(requestId, response);
  } catch (err) {
    if (team && err instanceof RequestNotPendingError) throw new RpcError(ErrorCode.RequestNotPending, err.message);
    throw err;
  }
  if (receipt) await send(core, sessionId, receipt.followUp);
}
