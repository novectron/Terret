import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { redactToolTokens, toolServerBinding, type SessionConfig } from "../src/index.ts";

it("scrubs echoed launch headers and revokes each HTTP grant once", () => {
  const token = randomUUID();
  const revoke = vi.fn();
  const config: SessionConfig = { cwd: ".", mode: "default", toolServers: [
    { kind: "http", name: "test", url: "http://localhost", tokenEnvVar: "TEST", token, revoke },
  ] };
  const event = { text: "Bearer " + token, nested: [{ [token]: token }] };
  expect(redactToolTokens(config, event)).toEqual({ text: "Bearer [redacted]", nested: [{ "[redacted]": "[redacted]" }] });
  const binding = toolServerBinding(config);
  binding.revoke();
  binding.revoke();
  expect(revoke).toHaveBeenCalledOnce();
});
