import { expect, it, vi } from "vitest";
import type { TerretClient } from "@terret/client-sdk";
import { browserAccess } from "../src/main/browser/access.ts";

it("authorizes an exact origin per chat and drops unanswered or revoked prompts", async () => {
  const events = new Map<string, Function>();
  const request = vi.fn(async () => ({ accepted: true }));
  const client = { state: "open", request, on: (name: string, cb: Function) => events.set(name, cb), onState: vi.fn() };
  const opened = vi.fn();
  const access = browserAccess(vi.fn(), vi.fn(), async ({ operation }, controls) => {
    if (operation.op !== "tabs") throw Error();
    const origin = new URL(operation.args.url!).origin;
    if (!await controls.authorize(origin)) return { error: true, text: "denied" };
    controls.check();
    opened(origin);
    return { text: "ok" };
  });
  access.connect(client as unknown as TerretClient);
  const grant = crypto.randomUUID(), sessionId = "one";
  function open(port: number, initial = false) {
    const payload = { sessionId, grant, requestId: crypto.randomUUID(), expires: Date.now() + 5000, ...(initial && { initial }),
      operation: { op: "tabs", args: { action: "new", url: "http://localhost:" + port + "/docs?q=sample" } } };
    events.get("browser.request")!(payload);
    return payload;
  }
  const flush = () => new Promise(resolve => setImmediate(resolve));
  open(8080, true);
  const first = access.state(sessionId).pending!;
  expect(first).toMatchObject({ origin: "http://localhost:8080", site: true });
  access.answer("two", first.requestId, true);
  expect(opened).not.toHaveBeenCalled();
  access.answer(sessionId, first.requestId, true);
  await flush();
  open(8080);
  await flush();
  expect(opened).toHaveBeenCalledTimes(2);
  open(8081);
  access.answer(sessionId, first.requestId, true);
  access.answer(sessionId, access.state(sessionId).pending!.requestId, false);
  await flush();
  expect(access.state(sessionId).origins).toEqual(["http://localhost:8080"]);
  const next = open(8082);
  const stale = access.state(sessionId).pending!;
  events.get("browser.cancel")!(next);
  access.answer(sessionId, stale.requestId, true);
  await flush();
  expect(access.state(sessionId).pending).toBeUndefined();
  access.revoke(sessionId, true);
  open(8083, true);
  await flush();
  expect(access.state(sessionId)).toMatchObject({ access: "paused", origins: [] });
  expect(opened).toHaveBeenCalledTimes(2);
});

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
  const { grant } = request.mock.lastCall![1] as unknown as { grant: string };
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
