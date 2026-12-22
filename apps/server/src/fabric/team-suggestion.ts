import { PROPOSE_TEAM } from "@terret/protocol";

export const TEAM_SUGGESTION_RULE = `When a task would greatly benefit from parallel agents or independent review, or the user asks for a team, call ${PROPOSE_TEAM} to offer a Terret team. Never offer one for small or sequential tasks unless the user asks. When the user asks you to delegate the work or to lead linked chats, do that instead of offering a team. Let the user respond to the offer in the chat before starting or delegating the work. After dismissal, only offer another team if the user explicitly asks for one.`;

export const TEAM_SUGGESTION_DESCRIPTION = "Offer the user a Terret team, where agents share the work, review each other and coordinate without a lead. Give a draft Goal, additional teammates, and one reason. The user decides whether to review and create it. When the user asked you to delegate the work, delegate instead.";
export const TEAM_SUGGESTION_DISMISSED = "The user dismissed a team suggestion in this chat. Only suggest another if the user explicitly asks for one.";
