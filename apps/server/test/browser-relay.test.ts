import { expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { Router } from "../src/router.ts";
import type { Connection } from "../src/connection.ts";
import { BrowserRelay } from "../src/browser-relay.ts";

function fixture() {
  const router = new Router();
  const hosts = new Map(["desktop", "second"].map(id => [id, { id, notify: vi.fn() }]));
  const relay = new BrowserRelay(router, id => hosts.get(id) as unknown as Connection, id => id !== "scheduled");
  const grant = randomUUID();
  const bind = (sessionId: string, clientId = "desktop", enable = true) =>
    router.dispatch("browser.bind", { sessionId, grant, enable }, { clientId });
  const run = (id: string) => relay.invoke(id, { op: "tabs", args: { action: "list" } }, () => true);
  const notify = hosts.get("desktop")!.notify;
  function reply(clientId: string, sessionId = "one") {
    const { requestId } = notify.mock.calls[0]![1];
    return router.dispatch("browser.reply", { sessionId, grant, requestId, result: { text: "ok" } }, { clientId });
  }
  return { router, relay, bind, run, reply, notify };
}

it("routes only initial tab creation to a registered desktop and keeps other chats private", async () => {
  const { router, relay, run, notify } = fixture();
  const open = (sessionId: string) => relay.invoke(sessionId, { op: "tabs", args: { action: "new", url: "https://example.org" } }, () => true);
  expect(await router.dispatch("browser.host", {}, { clientId: "remote" })).toEqual({ accepted: false });
  expect(await router.dispatch("browser.host", {}, { clientId: "desktop" })).toEqual({ accepted: true });
  expect(await router.dispatch("browser.host", {}, { clientId: "second" })).toEqual({ accepted: false });
  expect(await run("one")).toEqual({ text: "[]" });
  expect((await open("scheduled")).error).toBe(true);
  expect((await relay.invoke("one", { op: "snapshot", args: { tabId: randomUUID() } }, () => true)).error).toBe(true);
  expect(notify).not.toHaveBeenCalled();
  const pending = open("one");
  expect(notify).toHaveBeenCalledWith("browser.request", expect.objectContaining({ initial: true, sessionId: "one" }));
  const { requestId, grant } = notify.mock.calls[0]![1];
  const params = { sessionId: "one", grant, requestId, result: { text: "opened" } };
  expect(await router.dispatch("browser.reply", params, { clientId: "second" })).toEqual({ accepted: false });
  await router.dispatch("browser.reply", params, { clientId: "desktop" });
  expect(await pending).toEqual({ text: "opened" });
  expect(await run("two")).toEqual({ text: "[]" });
  relay.disconnect("desktop");
  expect((await open("one")).error).toBe(true);
});

it("routes requests only to the owner and rejects other chats, schedules and stale results", async () => {
  const { bind, run, reply } = fixture();
  expect(await bind("scheduled")).toEqual({ accepted: false });
  expect(await bind("one", "remote")).toEqual({ accepted: false });
  expect(await bind("one")).toEqual({ accepted: true });
  expect(await bind("one", "second")).toEqual({ accepted: false });
  expect((await run("two")).error).toBe(true);
  const first = run("one");
  expect((await run("one")).error).toBe(true);
  expect(await reply("second")).toEqual({ accepted: false });
  expect(await reply("desktop", "two")).toEqual({ accepted: false });
  expect(await reply("desktop")).toEqual({ accepted: true });
  expect(await first).toEqual({ text: "ok" });
  expect(await reply("desktop")).toEqual({ accepted: false });
});

it.each(["revoke", "disconnect", "timeout"])("discards outstanding work on %s", async action => {
  vi.useFakeTimers();
  try {
    const { relay, bind, run, reply, notify } = fixture();
    await bind("one");
    const pending = run("one");
    if (action === "revoke") await bind("one", "desktop", false);
    if (action === "disconnect") relay.disconnect("desktop");
    if (action === "timeout") await vi.advanceTimersByTimeAsync(46_000);
    expect((await pending).error).toBe(true);
    expect(await reply("desktop")).toEqual({ accepted: false });
    expect(notify).toHaveBeenLastCalledWith("browser.cancel", expect.objectContaining({ sessionId: "one" }));
  } finally { vi.useRealTimers(); }
});
