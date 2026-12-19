import { setTimeout as delay } from "node:timers/promises";
import type { WebContents } from "electron";
import type { Controls } from "./access.ts";

export type Viewport = { width: number; height: number; revision: number; quiet: number };

// Run in the pointer's isolated world so its own appearance never invalidates a capture.
function observe(): Viewport {
  const world = globalThis as typeof globalThis & {
    activity?: { last: number; revision: number; stop(): void };
    marker?: { host: HTMLElement };
  };
  if (!world.activity) {
    const state = world.activity = { last: performance.now(), revision: 0, stop() {
      observer.disconnect();
      removeEventListener("scroll", changed, true);
      removeEventListener("resize", changed);
      delete world.activity;
    } };
    function changed() { state.last = performance.now(); state.revision++; }
    const observer = new MutationObserver(records => {
      if (records.some(r => r.type !== "childList" ||
          [...r.addedNodes, ...r.removedNodes].some(n => n !== world.marker?.host))) changed();
    });
    observer.observe(document, { childList: true, subtree: true, characterData: true, attributes: true });
    addEventListener("scroll", changed, true);
    addEventListener("resize", changed);
  }
  return { width: innerWidth, height: innerHeight, revision: world.activity.revision,
    quiet: performance.now() - world.activity.last };
}

export function pageReadiness(wc: WebContents) {
  const pending = new Set<string>();
  let last = 0;
  wc.debugger.on("message", (_event, method, params) => {
    if (method === "Network.requestWillBeSent") {
      if (pending.size < 500) pending.add(params.requestId);
      last = performance.now();
    } else if ((method === "Network.loadingFinished" || method === "Network.loadingFailed") && pending.delete(params.requestId)) {
      last = performance.now();
    }
  });
  function reset() {
    pending.clear();
    last = performance.now();
  }
  function stop() {
    reset();
    if (!wc.isDestroyed() && !wc.isLoadingMainFrame()) {
      void wc.executeJavaScriptInIsolatedWorld(1002, [{ code: "globalThis.activity?.stop()" }]).catch(() => {});
    }
  }
  async function viewport(): Promise<Viewport> {
    return wc.executeJavaScriptInIsolatedWorld(1002, [{ code: "(" + observe.toString() + ")()" }]);
  }
  async function settle(controls: Controls, check: () => void) {
    const deadline = performance.now() + 2000;
    do {
      check();
      const page = await viewport();
      check();
      if (page.quiet >= 240 && !pending.size && performance.now() - last >= 240) return true;
      await delay(40, undefined, { signal: controls.signal });
    } while (performance.now() < deadline);
    return false;
  }
  return { reset, stop, viewport, settle };
}
