import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import { drag } from "../src/main/browser/drag.ts";

const start = { x: 2, y: 4 }, end = { x: 50, y: 100 };

it("releases a cancelled drag before control returns to the user", async () => {
  const controller = new AbortController();
  const send = vi.fn(async (_method: string, _args?: Record<string, unknown>) => ({}));
  const inspector = Object.assign(new EventEmitter(), { sendCommand: send, isAttached: () => true });
  const wc = { debugger: inspector, isDestroyed: () => false } as unknown as Electron.WebContents;
  const operation = drag(wc, send, controller.signal, start, end, async () => {}, async () => true);
  await vi.waitFor(() => expect(send).toHaveBeenCalledWith("Input.dispatchMouseEvent", expect.objectContaining({ type: "mousePressed" })),
    { interval: 5 });
  controller.abort();
  await expect(operation).rejects.toMatchObject({ name: "AbortError" });
  expect(send).toHaveBeenCalledWith("Input.dispatchMouseEvent", expect.objectContaining({ type: "mouseReleased", x: -1, y: -1 }));
  expect(send).toHaveBeenLastCalledWith("Input.setInterceptDrags", { enabled: false });
  expect(inspector.listenerCount("message")).toBe(0);
});
