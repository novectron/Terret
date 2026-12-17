import type { UserInput } from "@terret/protocol";
import { create } from "zustand";

export type PendingPrompt = { input: UserInput; dispatchId: string };

export const usePendingPrompts = create<{ prompts: Readonly<Record<string, PendingPrompt>> }>(() => ({ prompts: {} }));

export function showPendingPrompt(sessionId: string, input: UserInput, dispatchId: string) {
  usePendingPrompts.setState(s => ({ prompts: { ...s.prompts, [sessionId]: { input, dispatchId } } }));
}

export function clearPendingPrompt(sessionId: string, dispatchId: string) {
  usePendingPrompts.setState(s => {
    const current = s.prompts[sessionId];
    if (!current || current.dispatchId !== dispatchId) return s;
    const { [sessionId]: _, ...prompts } = s.prompts;
    return { prompts };
  });
}
