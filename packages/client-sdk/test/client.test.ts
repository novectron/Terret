import { afterEach, expect, it, vi } from "vitest";
import { TerretClient } from "../src/client.ts";

class Socket {
  static readonly OPEN = 1;
  readonly readyState = Socket.OPEN;
  readonly send = vi.fn();
  onopen?: () => void;
  onclose?: () => void;
  onmessage?: (event: { data: string }) => void;
  close() { this.onclose?.(); }
  receive(value: unknown) { this.onmessage?.({ data: JSON.stringify(value) }); }
}

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

it("ignores malformed envelopes, settles valid replies, and leaves discovery to the caller after close", async () => {
  vi.useFakeTimers();
  const socket = new Socket();
  const openSocket = vi.fn(function () { return socket; });
  vi.stubGlobal("WebSocket", Object.assign(openSocket, { OPEN: Socket.OPEN }));
  const client = new TerretClient({ url: "ws://localhost", token: "token", client: { kind: "test", name: "SDK test" } });
  const onState = vi.fn(), stopping = vi.fn();
  client.onState(onState);
  client.on("server.stopping", stopping);
  const hello = client.connect();
  socket.onopen!();
  socket.receive({ jsonrpc: "2.0", id: 1, result: {} });
  await hello;

  const response = client.request("draft.list");
  const settle = vi.fn();
  void response.then(settle);
  for (const value of [
    null,
    { jsonrpc: "2.0", id: 2 },
    { id: 2, result: [] },
    { jsonrpc: "2.0", id: 2, error: { message: "missing code" } },
    { jsonrpc: "2.0", id: 2, result: [], error: { code: -32603, message: "ambiguous" } },
    { jsonrpc: "2.0", id: 2, method: "server.stopping", result: [] },
  ]) socket.receive(value);
  await Promise.resolve();
  expect(settle).not.toHaveBeenCalled();
  expect(stopping).not.toHaveBeenCalled();
  socket.receive({ jsonrpc: "2.0", id: 2, result: [] });
  await expect(response).resolves.toEqual([]);

  const error = client.request("draft.list");
  socket.receive({ jsonrpc: "2.0", id: 3, error: { code: -32603, message: "server error" } });
  await expect(error).rejects.toMatchObject({ code: -32603, message: "server error" });
  socket.receive({ jsonrpc: "2.0", method: "server.stopping", params: { reason: "shutdown" } });
  expect(stopping).toHaveBeenCalledWith({ reason: "shutdown" });
  const pending = client.request("draft.list");
  socket.close();
  await expect(pending).rejects.toThrow("Connection closed");
  await vi.advanceTimersByTimeAsync(10_000);
  expect(onState.mock.calls).toEqual([["connecting"], ["open"], ["closed"]]);
  expect(openSocket).toHaveBeenCalledOnce();
});
