import { z } from "zod";

export const PROPOSE_TEAM = "propose_team";
export const TeamSuggestionState = z.enum(["offered", "open", "dismissed", "created"]);
export const TeamSuggestionRef = z.object({ sessionId: z.string(), id: z.string() });
export const TeamSuggestionGoal = z.string().trim().min(1).max(16_000);
export const ProposeTeamParams = z.strictObject({
  goal: TeamSuggestionGoal.describe("Draft Goal for the team"),
  agents: z.array(z.strictObject({
    harness: z.string().min(1).describe("CLI for this additional teammate"),
    model: z.string().trim().min(1).max(200).nullish().describe("Model ID, or omit to use the CLI default"),
  })).min(1).max(8).describe("Additional teammates. The current agent is already included."),
  reason: z.string().trim().min(1).max(300).regex(/^[^\r\n]+$/).describe("One line on why a team would help"),
});
export type ProposeTeamParams = z.infer<typeof ProposeTeamParams>;
