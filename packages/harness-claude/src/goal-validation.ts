export const goalValidation = { clearWords: ["clear", "stop", "off", "reset", "none", "cancel"], maxLength: 4000,
  clearMessage: "Enter a goal condition. Claude Code uses that word to clear a goal.",
  tooLong: "A Claude Code goal can have up to 4,000 characters." };

export function validateClaudeGoal(objective: string) {
  if (goalValidation.clearWords.includes(objective.toLowerCase())) throw new Error(goalValidation.clearMessage);
  if (objective.length > goalValidation.maxLength) throw new Error(goalValidation.tooLong);
}
