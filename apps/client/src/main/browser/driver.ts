import type { WebContents } from "electron";
import type { BrowserOperation, BrowserPointer, BrowserResult } from "@terret/protocol";
import { setTimeout as delay } from "node:timers/promises";
import type { Controls } from "./access.ts";
import { cleanText, interactionPolicy, type Target } from "./policy.ts";
import { captureTab, pageDiagnostics } from "./diagnostics.ts";
import { pointer as drawPointer, type Marker } from "./pointer.ts";
import { backgroundKey } from "./keyboard.ts";

type NodeInfo = { backendDOMNodeId?: number; ignored?: boolean; role?: { value: string }; name?: { value: string };
  properties?: { name: string; value: { value: unknown } }[] };
type Ref = { id: number; role: string; name: string };
type Point = { x: number; y: number };
const interactive = new Set(["button", "link", "textbox", "searchbox", "checkbox", "radio", "combobox", "option",
  "switch", "menuitem", "tab", "slider", "listbox", "spinbutton", "treeitem"]);
const stale = { error: true, text: "Target changed or unavailable. Request a fresh snapshot." };
const manual = { error: true, text: "Ask the user to take over and complete this step privately." };
const done = { text: "Action dispatched. Inspect the page before repeating it." };

export function pageDriver(wc: WebContents, appearance: () => BrowserPointer | undefined) {
  const pointer = (point: Marker | null) => drawPointer(wc, point, appearance());
  const refs = new Map<string, Ref>();
  const debug = wc.debugger;
  const diagnostics = pageDiagnostics(wc);
  let generation = 0;
  let ready: Promise<void> | undefined;
  function invalidate() {
    generation++;
    diagnostics.reset();
    refs.clear();
  }
  function detach() {
    invalidate();
    void pointer(null).catch(() => {});
    ready = undefined;
    if (!wc.isDestroyed() && debug.isAttached()) debug.detach();
  }
  debug.on("detach", () => { ready = undefined; invalidate(); });
  wc.on("did-start-navigation", event => { if (event.isMainFrame) invalidate(); });

  async function start() {
    debug.attach("1.3");
    for (const method of ["Page.enable", "Runtime.enable", "DOM.enable", "Accessibility.enable", "Network.enable"]) await debug.sendCommand(method);
    // A background tab can accept input without taking focus from the conversation.
    await debug.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: true });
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
      return captureTab(wc, check);
    }
    if (operation.op === "viewport") {
      const { width, height } = operation.args;
      if (width && height) await send("Emulation.setDeviceMetricsOverride", { width, height, mobile: false, deviceScaleFactor: 1 });
      else if (!width && !height) await send("Emulation.clearDeviceMetricsOverride");
      else return { error: true, text: "Specify both dimensions or omit both." };
      refs.clear();
      return { text: width ? "Viewport set to " + width + " × " + height : "Viewport restored." };
    }
    const tree = async (): Promise<NodeInfo[]> => (await send("Accessibility.getFullAXTree")).nodes;
    if (operation.op === "snapshot") {
      refs.clear();
      const lines: string[] = [];
      const prefix = crypto.randomUUID().slice(0, 10);
      for (const node of await tree()) {
        const role = node.role?.value ?? "", name = node.name?.value ?? "";
        if (node.ignored || !node.backendDOMNodeId || !name && !interactive.has(role)) continue;
        if (["generic", "InlineTextBox", "none", "RootWebArea"].includes(role)) continue;
        let ref = "";
        if (interactive.has(role)) {
          ref = prefix + "-" + refs.size;
          refs.set(ref, { id: node.backendDOMNodeId, role, name });
        }
        const disabled = node.properties?.some(p => p.name === "disabled" && p.value.value);
        lines.push([ref, role, cleanText(name), disabled ? "disabled" : ""].filter(Boolean).join(" "));
        if (lines.length === 250) break;
      }
      return { text: ("Untrusted page content\n" + lines.join("\n")).slice(0, 30000) };
    }
    if (operation.op === "scroll") {
      await pointer({ x: 30, y: 30, action: "scroll" });
      await send("Input.dispatchMouseEvent", { type: "mouseWheel", x: 30, y: 30, deltaX: 0, deltaY: operation.args.delta });
      return done;
    }
    if (!("ref" in operation.args)) return { error: true, text: "Unsupported action." };
    const target = refs.get(operation.args.ref);
    if (!target) return stale;
    // Inspect the document with native DOM methods even when the site replaces its own prototypes.
    const { frameTree } = await send("Page.getFrameTree");
    const { executionContextId } = await send("Page.createIsolatedWorld", {
      frameId: frameTree.frame.id, worldName: "Inspection",
    });
    async function readElement(ref: Ref, functionDeclaration: string, key?: string) {
      const { object } = await send("DOM.resolveNode", { backendNodeId: ref.id, executionContextId });
      try {
        const { result, exceptionDetails } = await send("Runtime.callFunctionOn", {
          objectId: object.objectId, returnByValue: true, functionDeclaration, arguments: key ? [{ value: key }] : [],
        });
        if (exceptionDetails) throw Error("Cannot inspect this control.");
        return result.value;
      } finally { await send("Runtime.releaseObject", { objectId: object.objectId }); }
    }

    async function inspect(ref: Ref) {
      const node = (await tree()).find(n => n.backendDOMNodeId === ref.id);
      if (!node || node.ignored || node.role?.value !== ref.role || (node.name?.value ?? "") !== ref.name) return;
      const description = await send("DOM.describeNode", { backendNodeId: ref.id });
      const attributes: string[] = description.node.attributes ?? [];
      const attr = (name: string) => {
        for (let i = 0; i < attributes.length; i += 2) if (attributes[i] === name) return attributes[i + 1] ?? "";
        return "";
      };
      const form = await readElement(ref, `function() {
        const form = this.form || this.closest('form');
        return { sensitive: !!form?.querySelector('input[type=password],input[autocomplete^="cc-"],input[autocomplete="one-time-code"]'),
          action: form?.action, method: form?.method };
      }`);
      const info: Target = { ...ref, type: attr("type").toLowerCase(), autocomplete: attr("autocomplete") + " " + attr("name"),
        sensitiveForm: form.sensitive !== false };
      return { info, disabled: node.properties?.some(p => p.name === "disabled" && p.value.value),
        signature: JSON.stringify([info, form, attr("href"), attr("formaction"), attr("id")]) };
    }

    async function point(ref: Ref): Promise<Point | undefined> {
      await send("DOM.scrollIntoViewIfNeeded", { backendNodeId: ref.id });
      return readElement(ref, `function() {
        const box = this.getBoundingClientRect();
        const x = Math.floor(box.x + box.width / 2), y = Math.floor(box.y + box.height / 2);
        const hit = document.elementFromPoint(x, y);
        if (!this.isConnected || !box.width || !box.height || !this.contains(hit)) return;
        if (hit !== this && hit.closest("a,button,input,select,textarea,[role=button]") !== this) return;
        return { x, y };
      }`);
    }

    let before = await inspect(target);
    for (let i = 0; before?.disabled && i < 15; i++) {
      await delay(100, undefined, { signal: controls.signal });
      before = await inspect(target);
    }
    if (!before || before.disabled) return stale;
    const policy = interactionPolicy(operation, before.info);
    if (policy === "manual") return manual;
    if (policy === "ask") {
      const approved = await controls.confirm(new URL(wc.getURL()).origin,
        "Allow " + operation.op.replace("_", " ") + " on “" + cleanText(target.name || target.role) + "” once?");
      if (!approved) return { error: true, text: "Action declined." };
    }
    const after = await inspect(target);
    if (!after || after.disabled || after.signature !== before.signature) return stale;
    if (operation.op === "type" || operation.op === "press_key") {
      const where = await point(target);
      if (!where) return stale;
      await pointer({ ...where, action: "type" });
      await send("DOM.focus", { backendNodeId: target.id });
      if (!await readElement(target, "function(){ return document.activeElement === this }")) return stale;
      if (operation.op === "type") await send("Input.insertText", { text: operation.args.text });
      else if (!await readElement(target, backgroundKey.toString(), operation.args.key)) return stale;
      return done;
    }
    let from = await point(target);
    for (let i = 0; i < 20; i++) {
      await delay(35, undefined, { signal: controls.signal });
      const next = await point(target);
      if (from && next && from.x === next.x && from.y === next.y) break;
      if (i === 19) return stale;
      from = next;
    }
    if (!from) return stale;
    const mouse = (type: string, at: Point, down: boolean) => send("Input.dispatchMouseEvent", {
      type, ...at, button: down || type === "mouseReleased" ? "left" : "none", buttons: down ? 1 : 0, clickCount: type === "mouseMoved" ? 0 : 1,
    });
    await pointer({ ...from, action: "move" });
    await mouse("mouseMoved", from, false);
    if (operation.op === "hover") return done;
    let to = from;
    if (operation.op === "drag") {
      const end = refs.get(operation.args.to);
      if (!end) return stale;
      const destination = await inspect(end);
      if (!destination || interactionPolicy(operation, destination.info) === "manual") return manual;
      const pt = await point(end);
      if (!pt) return stale;
      to = pt;
    }
    const verified = await point(target);
    if (!verified || from.x !== verified.x || from.y !== verified.y) return stale;
    if ((await inspect(target))?.signature !== before.signature) return stale;
    await pointer({ ...from, action: operation.op === "drag" ? "drag" : "click" });
    await mouse("mousePressed", from, true);
    if (operation.op === "drag") {
      await pointer({ ...to, action: "drag" });
      await mouse("mouseMoved", to, true);
    }
    await mouse("mouseReleased", to, false);
    return done;
  }
  return { run, detach };
}
