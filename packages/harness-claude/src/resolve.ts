import { dirname, join } from "node:path";
import { executableCandidates, trustedFile, isWindowsShim } from "@terret/platform";

/**
 * The native installer puts claude.exe in ~/.local/bin, which is often not on
 * PATH on Windows. An npm install leaves a .cmd shim, which Node can't spawn
 * without a shell, so we look for the real executable behind it.
 */
export function resolveClaude(override?: string | null, env: NodeJS.ProcessEnv = process.env): string | null {
  for (const candidate of executableCandidates("claude", override, env)) {
    if (!isWindowsShim(candidate) && (override || process.platform !== "win32" || /\.exe$/i.test(candidate))) return candidate;
    const winget = join(dirname(candidate), "..", "Packages", "Anthropic.ClaudeCode_Microsoft.Winget.Source_8wekyb3d8bbwe", "claude.exe");
    if (isWindowsShim(candidate) && trustedFile(winget)) return winget;
    // npm global install: <prefix>/node_modules/@anthropic-ai/claude-code/...
    const pkg = join(dirname(candidate), "node_modules", "@anthropic-ai", "claude-code");
    for (const rel of [join("bin", "claude.exe"), "claude.exe"]) {
      const exe = join(pkg, rel);
      if (trustedFile(exe)) return exe;
    }
  }
  return null;
}
