import type { Query } from "@anthropic-ai/claude-agent-sdk";
import type { CodeReview } from "@terret/protocol";

export async function supportsReview(q: Pick<Query, "supportedCommands">): Promise<boolean> {
  try {
    return (await q.supportedCommands()).some(c => c.name === "code-review" && c.builtin !== false);
  } catch {
    return false;
  }
}

export function pullRequestOptions(command?: { argumentHint?: string }) {
  const hint = command?.argumentHint ?? "";
  if (hint.includes("<pr#>")) return { fix: hint.includes("--fix"), comment: hint.includes("--comment") };
}

export const reviewTargets = ["currentDiff", "baseBranch", "path", "pullRequest"] as const;
export type ClaudeReview = { effort: NonNullable<CodeReview["effort"]>; target: Extract<CodeReview["target"], { type: typeof reviewTargets[number] }> };

export function reviewCommand({ effort, target }: ClaudeReview): string {
  const command = "/code-review " + effort;
  if (target.type === "pullRequest") return [command, ...(target.fix ? ["--fix"] : []), ...(target.comment ? ["--comment"] : []),
    `${target.repository}/pull/${target.number}`].join(" ");
  if (target.type === "currentDiff") return command;
  let argument = target.type === "baseBranch" ? target.branch : target.path.replaceAll("\\", "/");
  // Even "main" or "42" is a filename when the person chose Path.
  if (target.type === "path" && !/^(?:[a-z]:|\/|\.{1,2}(?:\/|$))/i.test(argument)) argument = "./" + argument;
  return command + " " + (/[\s']/.test(argument) ? '"' + argument + '"' : argument);
}
