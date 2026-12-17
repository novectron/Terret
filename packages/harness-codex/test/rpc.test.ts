import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import { connect } from "../src/connection.ts";
import { CodexRpc, ProcessTransport } from "../src/rpc.ts";

const { spawn } = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("node:child_process", () => ({ spawn }));

function processFixture() {
  return Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    exitCode: null as number | null, signalCode: null });
}

it("keeps RPC open after exit until buffered stdout frames have been received", async () => {
  const process = processFixture();
  spawn.mockReturnValueOnce(process);
  const transport = new ProcessTransport("fake", [], {});
  const log = vi.fn();
  const rpc = new CodexRpc(transport, log);
  const closed = vi.fn(), notification = vi.fn();
  rpc.onClose(closed);
  rpc.onNotification(notification);
  const reply = rpc.request("fixture");
  process.exitCode = 1;
  process.emit("exit", process.exitCode, null);
  expect(rpc.closed).toBe(false);
  process.stdout.write("private content\n");
  process.stdout.write('{"method":"turn/completed","params":{"turnId":"native"}}\n');
  process.stdout.end('{"id":1,"result":{"accepted":true}}');
  process.emit("close", process.exitCode, null);
  await expect(reply).resolves.toEqual({ accepted: true });
  expect(notification).toHaveBeenCalledWith("turn/completed", { turnId: "native" });
  expect(log).toHaveBeenCalledExactlyOnceWith("Unparseable Codex RPC frame");
  expect(closed).toHaveBeenCalledExactlyOnceWith("exited with code 1");
});

it("summarizes startup failures without exposing stderr", async () => {
  const process = processFixture();
  spawn.mockReturnValueOnce(process);
  const started = connect(() => new ProcessTransport("fake", [], {}));
  process.stderr.end("private startup diagnostics");
  process.exitCode = 1;
  process.emit("exit", process.exitCode, null);
  process.emit("close", process.exitCode, null);
  await expect(started).rejects.toThrow(/^Could not start codex app-server: codex app-server closed \(exited with code 1\) during initialize$/);
});
