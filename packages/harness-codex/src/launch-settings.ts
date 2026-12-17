import { z } from "zod";
import type { SessionLaunch } from "@terret/protocol";

const name = z.string().trim().min(1);
const launchSettings = z.strictObject({
  provider: name.optional(), model: name.optional(),
  webSearch: z.enum(["disabled", "cached", "live"]).optional(),
  features: z.record(z.string().regex(/^[a-z][a-z0-9_]*$/), z.boolean()).optional(),
});

export function launchFor(launch?: SessionLaunch) {
  if (!launch || launch.harness !== "codex") return;
  const { harness: _harness, ...options } = launch;
  return launchSettings.parse(options);
}
