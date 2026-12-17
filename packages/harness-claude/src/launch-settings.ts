import { z } from "zod";
import type { SessionLaunch } from "@terret/protocol";

const name = z.string().trim().min(1);
export const launchSettings = z.strictObject({
  tools: z.array(name).optional(), allowedTools: z.array(name).optional(), disallowedTools: z.array(name).optional(),
  appendSystemPrompt: name.optional(), settingSources: z.array(z.enum(["user", "project", "local"])).optional(),
  fallbackModel: name.optional(), advisorModel: name.optional(), agent: name.optional(),
});

export function launchFor(launch?: SessionLaunch) {
  if (!launch || launch.harness !== "claude") return;
  const { harness: _harness, ...options } = launch;
  return launchSettings.parse(options);
}
