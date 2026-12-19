import type { WebContents } from "electron";
import type { BrowserOperation, BrowserPointer, BrowserResult } from "@terret/protocol";
import { setTimeout as delay } from "node:timers/promises";
import type { Controls } from "./access.ts";
import { cleanText, interactionPolicy } from "./policy.ts";
import { captureTab, pageDiagnostics } from "./diagnostics.ts";
import { pointer as drawPointer, type Marker } from "./pointer.ts";
import { backgroundKey } from "./keyboard.ts";
import { snapshot, type NodeInfo, type Ref } from "./snapshot.ts";
import { mapPoint, pageTargets, type Capture, type PageTarget, type Point } from "./targets.ts";
import { drag, mouse } from "./drag.ts";
import { pageReadiness } from "./readiness.ts";

const stale = { error: true, text: "Target changed or unavailable. Request a fresh snapshot." };
const manual = { error: true, text: "Ask the user to take over and complete this step privately." };
const done = { text: "Action dispatched. Inspect the page before repeating it." };

export function pageDriver(wc: WebContents, appearance: () => BrowserPointer | undefined) {
  const pointer = (point: Marker | null) => drawPointer(wc, point, appearance());
  const refs = new Map<string, Ref>();
  const debug = wc.debugger;
  const diagnostics = pageDiagnostics(wc);
  const readiness = pageReadiness(wc);
  let capture: Capture | undefined;
  let generation = 0;
  let ready: Promise<void> | undefined;
  function invalidate() {
    generation++;
    readiness.reset();
    capture = undefined;
    diagnostics.reset();
    refs.clear();
  }
  function detach() {
    invalidate();
    readiness.stop();
    void pointer(null).catch(() => {});
    ready = undefined;
    if (!wc.isDestroyed() && debug.isAttached()) debug.detach();
  }
  debug.on("detach", () => { ready = undefined; invalidate(); });
  wc.on("did-start-navigation", event => { if (event.isMainFrame) invalidate(); });

  async function start() {
    debug.attach("1.3");
    for (const method of ["Network.enable", "Page.enable", "Runtime.enable", "DOM.enable", "Accessibility.enable"]) await debug.sendCommand(method);
    // A background tab can accept input without taking focus from the conversation.
    await debug.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: true });
  }

  async function navigate(url: string, controls: Controls): Promise<boolean> {
    controls.check();
    // A new tab may not answer debugger commands until its first navigation starts.
    ready ??= start();
    const loading = Promise.all([ready, wc.loadURL(url)]);
    const loaded = await Promise.race([
      loading.then(() => true),
      delay(12_000, false, { signal: controls.signal, ref: false }),
    ]);
    if (!loaded) return false;
    const current = generation;
    const check = () => {
      controls.check();
      if (current !== generation || wc.isDestroyed() || !controls.allowed(wc.getURL())) throw Error("Page changed");
    };
    return readiness.settle(controls, check);
  }

  async function run(operation: BrowserOperation, controls: Controls): Promise<BrowserResult> {
    const current = generation;
    const check = () => {
      controls.check();
      if (current !== generation || wc.isDestroyed() || wc.isLoadingMainFrame() || !controls.allowed(wc.getURL()))
        throw Error("Page changed");
    };
    check();
    try { await (ready ??= start()); }
    catch { detach(); return { error: true, text: "Browser automation unavailable for this tab." }; }
    const send = async (method: string, args?: Record<string, unknown>) => {
      check();
      const result = await debug.sendCommand(method, args);
      check();
      return result;
    };
    check();
    diagnostics.begin();
    if (operation.op === "network" || operation.op === "console") return diagnostics.read(operation.op);
    if (operation.op === "screenshot") {
      await pointer(null);
      capture = undefined;
      await readiness.settle(controls, check);
      const { capture: frame, ...result } = await captureTab(wc, check, await readiness.viewport());
      capture = frame;
      return result;
    }
    if (operation.op === "viewport") {
      const { width, height } = operation.args;
      if (width && height) await send("Emulation.setDeviceMetricsOverride", { width, height, mobile: false, deviceScaleFactor: 1 });
      else if (!width && !height) await send("Emulation.clearDeviceMetricsOverride");
      else return { error: true, text: "Specify both dimensions or omit both." };
      capture = undefined;
      refs.clear();
      return { text: width ? "Viewport set to " + width + " × " + height : "Viewport restored." };
    }
    const tree = async (): Promise<NodeInfo[]> => (await send("Accessibility.getFullAXTree")).nodes;
    if (operation.op === "snapshot" || operation.op === "find") {
      const settled = await readiness.settle(controls, check);
      const text = snapshot(await tree(), refs, operation.op === "find" ? operation.args : undefined);
      return { text: settled ? text : "Page still changing. Check again if content is missing.\n" + text };
    }
    if (operation.op === "scroll") {
      await pointer({ x: 30, y: 30, action: "scroll" });
      await send("Input.dispatchMouseEvent", { type: "mouseWheel", x: 30, y: 30, deltaX: 0, deltaY: operation.args.delta });
      return done;
    }
    if (operation.op === "tabs" || operation.op === "navigate") return { error: true, text: "Unsupported action." };
    const { atPoint, readElement, point, inspect } = await pageTargets(send, tree);
    const shot = "screenshotId" in operation.args ? operation.args.screenshotId : undefined;
    if (shot && capture?.id !== shot) return stale;
    async function resolve({ ref, x, y }: { ref?: string; x?: number; y?: number }): Promise<PageTarget | undefined> {
      if (ref) return refs.get(ref);
      if (x === undefined || y === undefined) return;
      const at = mapPoint(x, y, await readiness.viewport(), shot ? capture : undefined);
      return at && atPoint(at);
    }
    const target = await resolve(operation.args);
    if (!target) return stale;
    const end = operation.op === "drag" ? await resolve({
      ref: operation.args.to, x: operation.args.toX, y: operation.args.toY,
    }) : undefined;
    const destination = end && await inspect(end);
    if (operation.op === "drag" && (!destination || destination.disabled)) return stale;
    if (destination && interactionPolicy(operation, destination.info) === "manual") return manual;

    let before = await inspect(target);
    for (let i = 0; before?.disabled && i < 15; i++) {
      await delay(100, undefined, { signal: controls.signal });
      before = await inspect(target);
    }
    if (!before || before.disabled) return stale;
    const policy = interactionPolicy(operation, before.info);
    if (policy === "manual") return manual;
    if (policy === "ask" || (operation.op === "click" && !operation.args.ref)) {
      const label = (ref: PageTarget) => "“" + cleanText(ref.name || ref.role) + "”" +
        (ref.at ? " at (" + ref.at.x + ", " + ref.at.y + ")" : "");
      const action = end ? "Drag " + label(target) + " to " + label(end)
        : operation.op === "press_key" ? "Press " + operation.args.key + " on " + label(target)
        : "Click " + label(target);
      const approved = await controls.confirm(new URL(wc.getURL()).origin, action + "?");
      if (!approved) return { error: true, text: "Action declined." };
    }
    const after = await inspect(target);
    if (!after || after.disabled || after.signature !== before.signature) return stale;
    if (operation.op === "type" || operation.op === "press_key") {
      const where = await point(target, true);
      if (!where) return stale;
      await pointer({ ...where, action: "type" });
      await send("DOM.focus", { backendNodeId: target.id });
      if (!await readElement(target, "function(){ return document.activeElement === this }")) return stale;
      if (operation.op === "type") await send("Input.insertText", { text: operation.args.text });
      else if (!await readElement(target, backgroundKey.toString(), operation.args.key)) return stale;
      return done;
    }
    let from = await point(target, !end);
    for (let i = 0; i < 20; i++) {
      await delay(35, undefined, { signal: controls.signal });
      const next = await point(target);
      if (from && next && from.x === next.x && from.y === next.y) break;
      if (i === 19) return stale;
      from = next;
    }
    if (!from) return stale;
    const unchanged = async (ref: PageTarget, position: Point, signature: string) => {
      const here = await point(ref);
      return here?.x === position.x && here.y === position.y && (await inspect(ref))?.signature === signature;
    };
    await pointer({ ...from, action: "move" });
    if (!await unchanged(target, from, before.signature)) return stale;
    await mouse(send, "mouseMoved", from);
    if (operation.op === "hover") return done;
    if (end && destination) {
      const to = await point(end);
      if (!to || !await unchanged(end, to, destination.signature)) return stale;
      await pointer({ ...from, action: "drag" });
      if (!await unchanged(target, from, before.signature)) return stale;
      const dropped = await drag(wc, send, controls.signal, from, to,
        at => pointer({ ...at, action: "drag" }), () => unchanged(end, to, destination.signature));
      return dropped ? done : { error: true, text: "Drag interrupted. Inspect the page before retrying." };
    }
    await pointer({ ...from, action: "click" });
    if (!await unchanged(target, from, before.signature)) return stale;
    await mouse(send, "mousePressed", from, true);
    await mouse(send, "mouseReleased", from);
    return done;
  }
  return { run, navigate, detach };
}
