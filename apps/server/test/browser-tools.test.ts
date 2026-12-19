import { randomUUID } from "node:crypto";
import { TerretClient } from "@terret/client-sdk";
import { expect, it, onTestFinished, vi } from "vitest";
import { fixture } from "./team-host-fixture.ts";

it.each(["sdk", "http"])("binds browser tools to the originating chat over %s", async transport => {
  const f = await fixture();
  for (const adapter of [f.claude, f.codex])
    vi.spyOn(adapter, "catalog").mockResolvedValue({ models: [], modes: [], commands: [] });
  const harness = transport === "sdk" ? f.claude.id : f.codex.id;
  const adapter = transport === "sdk" ? f.claude : f.codex;
  adapter.capabilities.toolImages = "supported";
  const host = new TerretClient({ url: "ws://127.0.0.1:" + f.server.port, token: f.server.token,
    client: { kind: "tray", name: "Browser fixture" } });
  onTestFinished(() => host.close());
  await host.connect();
  const { id: sessionId } = await f.client.request("session.create", { projectId: f.project.id, harness, draft: {} });
  const tools = transport === "sdk" ? await f.claudeTools() : await f.codexTools();
  const list = () => tools.callTool({ name: "browser_tabs", arguments: { action: "list" } });
  expect((await list()).isError).toBe(true);
  const grant = randomUUID();
  const request = vi.fn();
  host.on("browser.request", message => {
    request(message);
    const result = message.operation.op === "screenshot" ? { text: "Tab", jpeg: "/9j/2Q==" } : { text: "[]" };
    void host.request("browser.reply", { sessionId, grant, requestId: message.requestId, result });
  });
  expect(await host.request("browser.bind", { sessionId, grant, enable: true })).toEqual({ accepted: true });
  expect((await list()).content).toEqual([{ type: "text", text: "[]" }]);
  expect(request).toHaveBeenCalledWith(expect.objectContaining({ sessionId, grant, operation: { op: "tabs", args: { action: "list" } } }));
  const tabId = randomUUID();
  for (const [name, args] of [
    ["find", { query: "settings", role: "button" }],
    ["click", { x: 0, y: 15, screenshotId: randomUUID() }],
    ["hover", { x: 10, y: 20 }],
    ["drag", { x: 40, y: 80, toX: 90, toY: 120 }],
  ] as const) {
    expect((await tools.callTool({ name: "browser_" + name, arguments: { tabId, ...args } })).content)
      .toEqual([{ type: "text", text: "[]" }]);
    expect(request).toHaveBeenLastCalledWith(expect.objectContaining({ sessionId, grant,
      operation: { op: name, args: { tabId, ...args } } }));
  }
  const screenshot = () => tools.callTool({ name: "browser_screenshot", arguments: { tabId: randomUUID() } });
  expect((await screenshot()).content).toEqual([{ type: "image", data: "/9j/2Q==", mimeType: "image/jpeg" }, { type: "text", text: "Tab" }]);
  adapter.capabilities.toolImages = "none";
  expect((await screenshot()).isError).toBe(true);
  await host.request("browser.bind", { sessionId, grant, enable: false });
  expect((await list()).isError).toBe(true);
  expect(request).toHaveBeenCalledTimes(6);
});
