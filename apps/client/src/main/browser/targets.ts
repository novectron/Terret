import type { NodeInfo, Ref } from "./snapshot.ts";
import type { Target } from "./policy.ts";
import type { Viewport } from "./readiness.ts";

export type Point = { x: number; y: number };
export type Capture = { id: string; viewport: Viewport; width: number; height: number };
export type Send = (method: string, args?: Record<string, unknown>) => Promise<any>;
export type PageTarget = Ref & { at?: Point };

export function mapPoint(x: number, y: number, viewport: Viewport, capture?: Capture): Point | undefined {
  const { width, height } = capture ?? viewport;
  if (x < 0 || y < 0 || x >= width || y >= height) return;
  if (capture && (capture.viewport.width !== viewport.width || capture.viewport.height !== viewport.height ||
      capture.viewport.revision !== viewport.revision)) return;
  return { x: Math.floor(x * viewport.width / width), y: Math.floor(y * viewport.height / height) };
}

export async function pageTargets(send: Send, tree: () => Promise<NodeInfo[]>) {
  const { frameTree } = await send("Page.getFrameTree");
  const frameId = frameTree.frame.id;
  const { executionContextId } = await send("Page.createIsolatedWorld", { frameId, worldName: "Inspection" });

  // Only the inspected document can supply a target. A point inside a label acts on its control.
  async function hitNode(at: Point): Promise<{ backendNodeId: number; localName: string } | undefined> {
    const { result } = await send("Runtime.evaluate", { contextId: executionContextId, expression: `(() => {
      const x = ${at.x}, y = ${at.y};
      let hit = document.elementFromPoint(x, y);
      while (hit?.shadowRoot) {
        const next = hit.shadowRoot.elementFromPoint(x, y);
        if (!next || next === hit) break;
        hit = next;
      }
      if (!hit || hit.closest("iframe,frame,object,embed")) return;
      const el = hit.closest("button,input,textarea,select,a[href],label,[role=button],[role=link],[draggable=true]") || hit;
      return el instanceof HTMLLabelElement && el.control ? el.control : el;
    })()` });
    if (!result.objectId) return;
    try {
      const { node } = await send("DOM.describeNode", { objectId: result.objectId });
      return node;
    } finally { await send("Runtime.releaseObject", { objectId: result.objectId }); }
  }

  async function atPoint(at: Point): Promise<PageTarget | undefined> {
    const node = await hitNode(at);
    if (!node) return;
    const info = (await tree()).find(n => n.backendDOMNodeId === node.backendNodeId && !n.ignored);
    const role = info?.role?.value;
    return { id: node.backendNodeId, role: role && role !== "generic" ? role : node.localName, name: info?.name?.value ?? "", at };
  }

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

  async function inspect(ref: PageTarget) {
    const node = (await tree()).find(n => !n.ignored && n.backendDOMNodeId === ref.id);
    if (ref.at) {
      const hit = await hitNode(ref.at);
      if (hit?.backendNodeId !== ref.id) return;
      const role = node?.role?.value;
      if ((role && role !== "generic" ? role : hit.localName) !== ref.role) return;
    } else if (!node || node.role?.value !== ref.role) return;
    if ((node?.name?.value ?? "") !== ref.name) return;
    const meta = await readElement(ref, `function() {
      const form = this.form || this.closest('form');
      return { sensitive: !!form?.querySelector('input[type=password],input[autocomplete^="cc-"],input[autocomplete="one-time-code"]'),
        action: form?.action, method: form?.method, href: this.getAttribute('href'), formAction: this.getAttribute('formaction'),
        id: this.id, type: this.getAttribute('type')?.toLowerCase() || '', name: this.getAttribute('name') || '',
        label: this.getAttribute('aria-label') || '', autocomplete: this.getAttribute('autocomplete') || '',
        disabled: !this.isConnected || this.matches(':disabled,[aria-disabled=true]') };
    }`);
    const info: Target = { role: ref.role, name: ref.name || meta.label, type: meta.type,
      autocomplete: meta.autocomplete + " " + meta.name, sensitiveForm: meta.sensitive !== false };
    const disabled = meta.disabled || node?.properties?.some(p => p.name === "disabled" && p.value.value);
    return { info, disabled, signature: JSON.stringify([ref, meta, !!disabled]) };
  }

  async function point(ref: PageTarget, scroll = false): Promise<Point | undefined> {
    if (ref.at) return ref.at;
    if (scroll) await send("DOM.scrollIntoViewIfNeeded", { backendNodeId: ref.id });
    return readElement(ref, `function() {
      const box = this.getBoundingClientRect();
      const x = Math.floor(box.x + box.width / 2), y = Math.floor(box.y + box.height / 2);
      const hit = document.elementFromPoint(x, y);
      if (!this.isConnected || !box.width || !box.height || !this.contains(hit)) return;
      if (hit !== this && hit.closest("a,button,input,select,textarea,[role=button]") !== this) return;
      return { x, y };
    }`);
  }
  return { atPoint, readElement, inspect, point };
}
