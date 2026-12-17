import type { InputPart, PendingRequest, UserInput } from "@terret/protocol";
import type { TurnStartParams } from "./generated/protocol.ts";
import type { CodexRpc } from "./rpc.ts";

export const planRequest = "item/plan/requestImplementation";

/** The desktop runtime's request is newer than the generated CLI protocol. */
export function implementationRequest(raw: unknown, id: string): PendingRequest | null {
  if (!raw || typeof raw !== "object" || !("turnId" in raw) || typeof raw.turnId !== "string" ||
      !("planContent" in raw) || typeof raw.planContent !== "string" || !raw.planContent.trim()) return null;
  return { id, kind: "plan_approval", plan: raw.planContent, turnId: raw.turnId, reason: null, defaultToNo: false,
    itemId: "itemId" in raw && typeof raw.itemId === "string" ? raw.itemId : null };
}

export function planPart(input: UserInput) {
  return input.find((part): part is Extract<InputPart, { type: "text" }> => part.type === "text" && !!part.planAction);
}

export async function preparePlanInput(rpc: CodexRpc, threadId: TurnStartParams["threadId"], input: UserInput,
  plan: Extract<InputPart, { type: "text" }>, fresh: boolean): Promise<UserInput> {
  const prompt = fresh && plan.planAction === "implement" ? (await rpc.call("thread/prepareApprovedPlan", {
    threadId, markdown: plan.text,
  })).prompt : null;
  const instruction = plan.planAction === "implement" ? "Implement this plan." : "Revise this plan using my feedback.";
  return input.map(part => part === plan ? { ...plan, text: prompt ?? `${instruction}\n\n${plan.text}` } : part);
}
