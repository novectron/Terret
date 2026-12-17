import { ConflictError, type SessionConfig } from "./types.ts";

export const jobChanged = () => new ConflictError("This job changed. Refresh and select it again.");

export const joinInstructions = (...parts: (string | undefined)[]) => parts.filter(Boolean).join("\n\n");

export function toolServerBinding(config?: SessionConfig) {
  const servers = config?.toolServers?.filter(s => s.kind === "http") ?? [];
  let revoked = false;
  return {
    servers,
    revoke() {
      if (revoked) return;
      revoked = true;
      for (const server of servers) server.revoke?.();
    },
  };
}

// Tool output and approval requests can echo launch headers. Scrub keys as well as values.
export function redactToolTokens<T>(config: SessionConfig, value: T): T {
  const tokens = config.toolServers?.flatMap(s => s.kind === "http" ? [s.token] : []);
  if (!tokens?.length) return value;
  const json = JSON.stringify(value);
  let clean = json;
  for (const token of tokens) clean = clean.replaceAll(token, "[redacted]");
  return clean === json ? value : JSON.parse(clean);
}
