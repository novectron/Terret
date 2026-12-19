import type { WebContents } from "electron";
import type { BrowserPointer } from "@terret/protocol";

export type Marker = { x: number; y: number; action: "move" | "click" | "drag" | "type" | "scroll" };

// This function runs in an isolated world. Keep typed text and page content out of the indicator.
function drawPointer(point: Marker | null, style?: BrowserPointer) {
  const state = globalThis as typeof globalThis & { marker?: {
    host: HTMLElement; label: HTMLElement; path: Element; pulse: HTMLElement; timer: number;
  } };
  if (!point || !style) {
    state.marker?.host.remove();
    clearTimeout(state.marker?.timer);
    delete state.marker;
    return;
  }
  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (!state.marker?.host.isConnected) {
    const host = document.createElement("div");
    host.setAttribute("aria-hidden", "true");
    host.inert = true;
    host.style.cssText = "all:initial!important;position:fixed!important;top:0!important;left:0!important;z-index:2147483647!important;width:0!important;height:0!important;pointer-events:none!important";
    const root = host.attachShadow({ mode: "closed" });
    const arrow = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    arrow.setAttribute("viewBox", "0 0 24 26");
    arrow.style.cssText = "position:absolute;left:-2px;top:-2px;width:24px;height:26px;filter:drop-shadow(0 1px 2px #0008);pointer-events:none";
    const path = document.createElementNS(arrow.namespaceURI, "path");
    path.setAttribute("d", "M2 2 21 15 12 16 7 24Z");
    path.setAttribute("stroke-width", "2");
    path.setAttribute("stroke-linejoin", "round");
    arrow.append(path);
    const label = document.createElement("span");
    label.style.cssText = "position:absolute;display:flex;align-items:center;gap:5px;white-space:nowrap;font:600 12px/18px system-ui;padding:2px 9px 2px 7px;border-radius:12px;box-shadow:0 1px 4px #0005;pointer-events:none";
    const pulse = document.createElement("div");
    pulse.style.cssText = "position:absolute;inset:-14px;width:24px;height:24px;border:2px solid;border-radius:50%;opacity:0;pointer-events:none";
    root.append(pulse, arrow, label);
    document.documentElement.append(host);
    state.marker = { host, pulse, path, label, timer: 0 };
  }
  const { host, label, path, pulse, timer } = state.marker;
  clearTimeout(timer);
  host.style.setProperty("transition", reduce || point.action === "drag" ? "none" : "transform 100ms ease-out", "important");
  host.style.setProperty("transform", "translate(" + point.x + "px," + point.y + "px)", "important");
  path.setAttribute("stroke", style.outline);
  path.setAttribute("fill", style.accent);
  pulse.style.borderColor = label.style.backgroundColor = style.accent;
  label.style.color = style.contrast;
  label.replaceChildren();
  if (style.logo) {
    const icon = document.createElement("canvas");
    icon.width = icon.height = 28;
    icon.style.cssText = "width:14px;height:14px";
    const ctx = icon.getContext("2d")!;
    ctx.fillStyle = style.contrast;
    ctx.fillRect(0, 0, 28, 28);
    const pixels = ctx.getImageData(0, 0, 28, 28);
    style.logo.forEach((alpha, i) => { pixels.data[4 * i + 3] = alpha; });
    ctx.putImageData(pixels, 0, 0);
    label.append(icon);
  }
  const name = document.createElement("span");
  name.style.cssText = "max-width:min(160px,60vw);overflow:hidden;text-overflow:ellipsis";
  name.textContent = style.name;
  label.append(name);
  const width = label.offsetWidth;
  const left = point.x + width + 20 > innerWidth ? Math.max(4 - point.x, -width - 8) : 16;
  label.style.left = left + "px";
  label.style.top = point.y > innerHeight - 44 ? "-28px" : "17px";
  if (point.action === "click" || point.action === "drag") {
    pulse.animate(reduce ? [{ opacity: 1 }, { opacity: 0 }] :
      [{ opacity: 1, transform: "scale(.4)" }, { opacity: 0, transform: "scale(1.8)" }], { duration: 400 });
  }
  state.marker.timer = window.setTimeout(() => host.remove(), 1400);
}

export async function pointer(wc: WebContents, point: Marker | null, style?: BrowserPointer) {
  if (point && !style) return;
  if (wc.isDestroyed() || wc.isLoadingMainFrame()) return;
  const code = "(" + drawPointer.toString() + ")(" + JSON.stringify(point) + "," + JSON.stringify(point && style) + ")";
  await wc.executeJavaScriptInIsolatedWorld(1002, [{ code }]);
}
