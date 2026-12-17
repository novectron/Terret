import { homedir } from "node:os";
import { join } from "node:path";
import type { ConfigWatchRule } from "@terret/harness-api";

export function configWatchRules(home = homedir(), env: NodeJS.ProcessEnv = process.env): ConfigWatchRule[] {
  return [{ dir: env.CODEX_HOME ?? join(home, ".codex"), recursive: true,
    match: path => path === "config.toml" || /^(skills|prompts)(\/|$)/.test(path) }];
}
