import { expect, it, vi } from "vitest";
import type { TerretClient } from "@terret/client-sdk";
import { browserAccess } from "../src/main/browser/access.ts";

it("blocks late results across takeover and returns only to the explicitly approved site", async () => {
  const events = new Map<string, Function>();
  const request = vi.fn(async () => ({ accepted: true }));
  const client = { state: "open", request, on: (name: string, cb: Function) => events.set(name, cb), onState: vi.fn() };
  let finish!: () => void;
  const operation = vi.fn(async () => {
    await new Promise<void>(resolve => { finish = resolve; });
    return { text: "late" };
  });
  const access = browserAccess(vi.fn(), vi.fn(), operation);
  access.connect(client as unknown as TerretClient);
  await access.allow("one", "https://example.org");
  const { grant } = request.mock.calls[0]![1] as unknown as { grant: string };
  const payload = { sessionId: "one", grant, requestId: crypto.randomUUID(), expires: Date.now() + 5000,
    operation: { op: "tabs", args: { action: "list" } } };
  events.get("browser.request")!(payload);
  expect(operation).toHaveBeenCalledOnce();
  await access.allow("two", "https://example.org");
  access.revoke("one", true);
  expect(access.state("one").access).toBe("paused");
  expect(access.state("two").access).toBe("allowed");
  await access.allow("one", "https://example.net");
  expect(access.state("one").origins).toEqual(["https://example.net"]);
  finish();
  events.get("browser.request")!(payload);
  await new Promise(resolve => setImmediate(resolve));
  expect(operation).toHaveBeenCalledOnce();
  expect(request).not.toHaveBeenCalledWith("browser.reply", expect.anything());
});
