import type { DraftLaunch, HarnessPresentation, SessionSummary, UserInput } from "@terret/protocol";
import { create } from "zustand";
import type { ReviewComment } from "../ui/diff-lines.ts";
import { emptyDraft, restoreQueuedInput, type ComposerDraft } from "../shell/composer-input.ts";

type Activity = { sending: boolean; reading: number };
export const draftActivity = create<Record<string, Activity>>(() => ({}));

export function updateActivity(id: string, update: (activity: Activity) => Activity) {
  draftActivity.setState(state => {
    const next = update(state[id] ?? { sending: false, reading: 0 });
    const { [id]: previous, ...others } = state;
    return next.sending || next.reading ? { ...others, [id]: next } : others;
  }, true);
}

type Drafts = Record<string, ComposerDraft>;

export const draftStore = create<{ launch: DraftLaunch; drafts: Drafts; defaultHarness: string }>(() => ({
  launch: { projectId: null, harness: "" }, drafts: {}, defaultHarness: "",
}));

export function setDrafts(update: Drafts | ((drafts: Drafts) => Drafts)) {
  draftStore.setState(state => {
    const next = typeof update === "function" ? update(state.drafts) : update;
    return next === state.drafts ? state : { drafts: { ...state.drafts, ...next } };
  });
}

export function stageGoal(id: string, objective: string, tokenBudget?: number | null) {
  setDrafts(s => {
    const previous = s[id]?.goal;
    const budget = tokenBudget === undefined ? previous?.tokenBudget : tokenBudget ?? undefined;
    return previous?.objective === objective && previous.tokenBudget === budget ? s :
      { [id]: { ...(s[id] ?? emptyDraft), goal: {
        id: previous?.objective === objective ? previous.id : crypto.randomUUID(), objective, tokenBudget: budget,
      } } };
  });
}

export function revisePlan(sessionId: string, markdown: string) {
  setDrafts(d => ({ [sessionId]: { ...(d[sessionId] ?? emptyDraft),
    plan: { type: "text", text: markdown, planAction: "revise" } } }));
}

export function addTerminalSelection(draftId: string, text: string) {
  if (!text.trim()) return;
  setDrafts(s => {
    const draft = s[draftId] ?? emptyDraft;
    return { [draftId]: { ...draft, terminalSelections: [...(draft.terminalSelections ?? []), { text }] } };
  });
}

export function addReviewComment(sessionId: string, comment: ReviewComment) {
  setDrafts(s => {
    const draft = s[sessionId] ?? emptyDraft;
    return { [sessionId]: { ...draft, reviewComments: [...(draft.reviewComments ?? []), { ...comment, id: crypto.randomUUID() }] } };
  });
}

/** Seed the destination draft even if its composer hasn't mounted yet. */
export function restoreComposerInput(session: Pick<SessionSummary, "id" | "cwd" | "harness" | "team" | "teamMember">, input: UserInput, rules?: HarnessPresentation["input"]) {
  setDrafts(d => {
    const draft = d[session.id] ?? emptyDraft;
    const parts = session.teamMember || session.team ? input.filter(p => p.type === "text") : input;
    return { [session.id]: restoreQueuedInput(draft, parts, session, rules) };
  });
}
