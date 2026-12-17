import type { Harness, SessionConfig } from "@terret/harness-api";
import type { Repos } from "@terret/store";

export const CORE_TEXT = "Terret tools connect you to features of the app you're running in, such as working with other agents. Ordinary tasks need none of them. When the user asks for one of these features, or a team message asks you to, call `terret_guide` first.";
export const CORE_PREAMBLE = `<terret_instructions>\n${CORE_TEXT}\n</terret_instructions>`;

export function currentRules(repos: Repos, id: string, rules: readonly string[] | undefined, enabled: boolean,
  solo?: SessionConfig["soloInstructions"]) {
  return (rules ? ["This is the current Terret team rulebook. It replaces earlier Terret team instructions for this chat.", ...rules] : [
    ...(repos.teams.hasTeamHistory(id) ? ["This chat no longer has Terret teammates. Disregard the earlier team rulebook. Reply to the user here in the chat."]
      : ["These are the current Terret instructions for this chat. They replace earlier Terret instructions."]),
    ...(enabled ? [CORE_TEXT] : []), ...(solo ? [solo()] : []),
  ]).join("\n\n");
}

export function withCoreText(config: SessionConfig, adapter: Pick<Harness, "developerInstructionsMaxBytes" | "displayName">): SessionConfig {
  const instructions = config.instructions ? `${config.instructions}\n\n${CORE_TEXT}` : CORE_TEXT;
  const limit = adapter.developerInstructionsMaxBytes;
  if (limit !== undefined && Buffer.byteLength(instructions) >= limit)
    throw new Error(adapter.displayName + " developer instructions must be under " + limit.toLocaleString("en-US") + " UTF-8 bytes");
  return { ...config, instructions };
}
