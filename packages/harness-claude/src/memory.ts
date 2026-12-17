import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { resolveSettings } from "@anthropic-ai/claude-agent-sdk";

/** The pinned SDK excludes checked-in project settings when resolving a custom auto-memory directory. */
export async function configuredMemoryDirectory(cwd: string) {
  const { effective } = await resolveSettings({ cwd, settingSources: ["user", "local"] });
  const path = effective.autoMemoryDirectory;
  if (path?.startsWith("~/")) return join(homedir(), path.slice(2));
  return path && isAbsolute(path) ? path : undefined;
}
