import { defaultSettings } from "@terret/protocol";
import { expect, it, vi } from "vitest";

it("rediscovers a crashed server and preserves the split and process IDs in the window", async () => {
  const sockets: Socket[] = [];
  const hellos: { token: string; client: { terretPid: number } }[] = [];
  class Socket {
    static OPEN = 1;
    readyState = Socket.OPEN;
    onopen?: () => void;
    onclose?: () => void;
    onmessage?: (message: { data: string }) => void;
    readonly url: string;
    constructor(url: string) {
      this.url = url;
      sockets.push(this);
      queueMicrotask(() => this.onopen?.());
    }
    close() { this.onclose?.(); }
    send(request: string) {
      const { id, method, params } = JSON.parse(request);
      if (method === "updates.list") {
        const result = [{ kind: "harness", id: "demo", policy: "notify", installed: true,
          current: "1.0." + sockets.length, status: "unknown" }];
        queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ jsonrpc: "2.0", id, result }) }));
        return;
      }
      if (method === "draft.list") {
        queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ jsonrpc: "2.0", id, result: [] }) }));
        return;
      }
      if (method === "settings.set") {
        const result = { ...defaultSettings(), profile: { name: "Mutation response" } };
        queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ jsonrpc: "2.0", id, result }) }));
        return;
      }
      hellos.push(params);
      const result = { server: { startedAt: String(sockets.length) }, settings: defaultSettings(), clientId: "window" };
      queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ jsonrpc: "2.0", id, result }) }));
    }
  }
  const getEndpoint = vi.fn()
    .mockResolvedValueOnce({ url: "ws://first", token: "first", terretPid: 123 })
    .mockRejectedValueOnce(new Error("Server unavailable"))
    .mockResolvedValueOnce({ url: "ws://second", token: "second", terretPid: 123 });
  vi.stubGlobal("WebSocket", Socket);
  vi.stubGlobal("window", { terret: { getEndpoint }, localStorage: { getItem: () => null, setItem: vi.fn() } });
  vi.stubGlobal("sessionStorage", { getItem: () => null, setItem: vi.fn() });
  try {
    const { connect, useConnection } = await import("../src/renderer/state/connection.ts");
    const { addShell, firstTerminal, useTerminalLayouts } = await import("../src/renderer/state/terminal-layout.ts");
    vi.useFakeTimers();
    expect(useConnection.getState().state).toBe("starting");
    const initial = connect();
    expect(useConnection.getState().state).toBe("starting");
    await Promise.all([initial, connect()]);
    expect(useConnection.getState().state).toBe("open");
    expect(useConnection.getState().updates).toMatchObject([{ current: "1.0.1" }]);
    const split = addShell(firstTerminal("session:a"), true);
    split.tabs = split.tabs.map(t => ({ ...t, terminalId: crypto.randomUUID() }));
    useTerminalLayouts.getState().update("session:a", () => split);
    sockets[0]!.onclose!();
    expect(useConnection.getState().state).toBe("reconnecting");
    await vi.advanceTimersByTimeAsync(500);
    expect(useConnection.getState()).toMatchObject({ state: "closed", error: "Server unavailable" });

    expect(vi.getTimerCount()).toBe(0); // Recovery waits for an explicit retry or restore.
    const recovery = connect();
    expect(useConnection.getState().state).toBe("reconnecting");
    await recovery;
    expect(useConnection.getState()).toMatchObject({ state: "open", error: undefined, server: { startedAt: "2" } });
    expect(vi.getTimerCount()).toBe(0);
    expect(useConnection.getState().updates).toMatchObject([{ current: "1.0.2" }]);
    expect(sockets.map(s => s.url)).toEqual(["ws://first", "ws://second"]);
    expect(hellos.map(h => [h.token, h.client.terretPid])).toEqual([["first", 123], ["second", 123]]);
    expect(useTerminalLayouts.getState().layouts["session:a"]).toEqual(split);

    const settings = { ...defaultSettings(), profile: { name: "Broadcast snapshot" } };
    const saving = useConnection.getState().updateSettings({ profile: { name: "My edit" } });
    sockets[1]!.onmessage!({ data: JSON.stringify({ jsonrpc: "2.0", method: "settings.changed", params: settings }) });
    await saving;
    expect(useConnection.getState().settings).toEqual(settings);

    // Settings or the tray stopping this server must leave it stopped.
    sockets[1]!.onmessage!({ data: JSON.stringify({ jsonrpc: "2.0", method: "server.stopping", params: { reason: "shutdown requested by client" } }) });
    expect(useConnection.getState().state).toBe("closed");
    expect(vi.getTimerCount()).toBe(0);
    expect(getEndpoint).toHaveBeenCalledTimes(3);
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
