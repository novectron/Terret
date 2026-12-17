export const decisionKinds = Object.freeze(["goal", "plan", "new_task", "dismiss_task", "chunks", "change_task", "assign", "role", "join",
  "switch_mode", "dispute", "finish"] as const);
export type DecisionKind = typeof decisionKinds[number];

export const voteAnswers = ["yes", "no", "abstain"] as const;
export type VoteAnswer = typeof voteAnswers[number];
