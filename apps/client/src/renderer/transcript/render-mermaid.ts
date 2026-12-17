import DOMPurify from "dompurify";

export type Diagram = { url: string; alt: string; width: number; height: number };
let sequence = 0;
let pending: Promise<unknown> = Promise.resolve();
let runtime: HTMLIFrameElement | undefined;

/** Serialize layouts through one lazy, opaque frame. Only the cleaned image reaches the transcript. */
export function renderMermaid(source: string, host: HTMLElement): Promise<Diagram | undefined> {
  const next = pending.then(async () => {
    if (!host.isConnected) return;
    const style = getComputedStyle(host);
    const read = (name: string) => style.getPropertyValue(name).trim();
    const id = ++sequence;
    const fresh = !runtime?.isConnected;
    const frame = fresh ? document.createElement("iframe") : runtime!;
    frame.style.width = `${host.clientWidth}px`;
    const svg = await new Promise<string>((resolve, reject) => {
      const send = () => frame.contentWindow?.postMessage({ type: "render", id, source,
        dark: document.documentElement.dataset.theme === "dark", font: style.fontFamily,
        background: read("--bg-window"), fill: read("--bg-secondary"), stroke: read("--label-secondary"), label: read("--label"),
      }, "*");
      const finish = () => {
        clearTimeout(timeout);
        window.removeEventListener("message", receive);
        frame.removeEventListener("load", send);
      };
      const receive = (event: MessageEvent) => {
        if (event.source !== frame.contentWindow || event.origin !== "null" || event.data?.id !== id) return;
        finish();
        if (typeof event.data.svg === "string") resolve(event.data.svg);
        else reject(new Error("Invalid Mermaid diagram"));
      };
      const timeout = setTimeout(() => {
        finish();
        frame.remove();
        runtime = undefined;
        reject(new Error("Mermaid layout timed out"));
      }, 8000);
      window.addEventListener("message", receive);
      if (!fresh) { send(); return; }
      runtime = frame;
      frame.className = "mermaid-runtime";
      frame.setAttribute("sandbox", "allow-scripts");
      frame.setAttribute("aria-hidden", "true");
      frame.inert = true;
      frame.tabIndex = -1;
      frame.addEventListener("load", send, { once: true });
      frame.src = new URL("mermaid-frame.html", document.baseURI).href;
      document.body.append(frame);
    });
    const cleaned = DOMPurify.sanitize(svg, {
      USE_PROFILES: { svg: true, svgFilters: true },
      FORBID_TAGS: ["a", "image", "feImage", "foreignObject"],
      FORBID_ATTR: ["href", "xlink:href", "src", "srcset"],
      RETURN_DOM_FRAGMENT: true,
    })?.querySelector("svg");
    const [, , width, height] = cleaned?.getAttribute("viewBox")?.trim().split(/[\s,]+/).map(Number) ?? [];
    if (!cleaned || !width || !height || width <= 0 || height <= 0 || !Number.isFinite(width + height)) throw new Error("Missing diagram size");
    const description = Array.from(cleaned.querySelectorAll(":scope > title, :scope > desc"), node => node.textContent?.trim()).filter(Boolean);
    const labels = [...new Set(Array.from(cleaned.querySelectorAll("text"), node => node.textContent?.trim()).filter(Boolean))];
    const alt = description.join(". ") || ["Mermaid diagram", ...labels.slice(0, 8), "View source for details"].join(". ");
    cleaned.setAttribute("width", String(width));
    cleaned.setAttribute("height", String(height));
    // SVG image mode preserves generated styles while denying scripts, navigation and subresources.
    const url = "data:image/svg+xml," + encodeURIComponent(new XMLSerializer().serializeToString(cleaned));
    return { url, alt, width, height };
  });
  pending = next.catch(() => {});
  return next;
}
