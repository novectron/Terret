import { ErrorCode, RpcError, hasSecretQuestion, type QuestionAnswers, type QuestionItem, type UserInput } from "@terret/protocol";
import type { TurnQueueRow } from "@terret/store";

/** The message snapshot and RPC may describe the same question in either order. */
export function mergeQuestion(saved: QuestionItem | undefined, incoming: QuestionItem): QuestionItem {
  if (!saved || hasSecretQuestion(incoming.questions)) return incoming;
  if (hasSecretQuestion(saved.questions)) return saved;
  if (incoming.delivery === "closed" && (saved.delivery === "open" || saved.delivery === "sending")) {
    if (saved.requestId && saved.requestId !== incoming.requestId) return saved;
    return { ...saved, delivery: "closed", detail: incoming.detail };
  }
  return saved.delivery === "open" && (!saved.requestId || incoming.requestId) ? { ...saved, ...incoming } : saved;
}

/** Queue edits, cancellation and background failures also settle the transcript card. */
export function settledQuestion(item: QuestionItem, row: TurnQueueRow | undefined, failure?: string): QuestionItem {
  if (!row || row.state === "failed") return { ...item, delivery: "open", queueId: undefined,
    detail: failure ?? (row ? "The queued answer could not be delivered." : "The queued answer was removed.") };
  if (row.state === "done" || row.state === "bound" || row.state === "folded") return { ...item, delivery: "answered" };
  return item;
}

export function questionInput(item: QuestionItem, answers: QuestionAnswers): UserInput {
  const lines = item.questions.map(q => {
    const values = answers[q.id];
    if (!Array.isArray(values) || !values.some(value => value.trim())) throw new RpcError(ErrorCode.InvalidParams, "Answer each question before sending.");
    return q.question + "\n" + values.join("\n");
  });
  return [{ type: "text", text: lines.join("\n\n") }];
}
