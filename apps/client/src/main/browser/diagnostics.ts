import type { WebContents } from "electron";
import type { BrowserResult } from "@terret/protocol";
import type { Capture } from "./targets.ts";
import type { Viewport } from "./readiness.ts";

// Keep only classifications. Raw console messages and request URLs can contain private data.
export function pageDiagnostics(wc: WebContents) {
  const errors: string[] = [], failures: string[] = [];
  const requests = new Map<string, { method: string; start: number }>();
  function add(list: string[], text: string) {
    if (list.length >= 30) list.shift();
    list.push(text);
  }
  function clear() {
    errors.length = failures.length = 0;
    requests.clear();
  }
  const inspector = wc.debugger;
  let origin: string | undefined;
  inspector.on("message", (_event, method, params) => {
    if (!origin || wc.isDestroyed() || URL.parse(wc.getURL())?.origin !== origin) return;
    if (method === "Runtime.exceptionThrown") {
      const detail = params.exceptionDetails;
      const kind = ["RangeError", "ReferenceError", "SyntaxError", "TypeError"].includes(detail?.exception?.className)
        ? detail.exception.className : "Exception";
      add(errors, kind + " at line " + (Number(detail?.lineNumber) + 1));
    }
    if (method === "Runtime.consoleAPICalled" && ["error", "assert", "warning"].includes(params.type))
      add(errors, params.type + " at line " + (Number(params.stackTrace?.callFrames?.[0]?.lineNumber ?? 0) + 1));
    if (method === "Network.requestWillBeSent") {
      const verb = params.request?.method;
      if (requests.size >= 200) requests.delete(requests.keys().next().value!);
      requests.set(params.requestId, { method: /^(GET|POST|PUT|DELETE|HEAD|OPTIONS|PATCH)$/.test(verb) ? verb : "Request", start: params.timestamp });
    }
    if (method !== "Network.responseReceived" && method !== "Network.loadingFailed") return;
    const request = requests.get(params.requestId);
    requests.delete(params.requestId);
    if (!request) return;
    const status = method === "Network.loadingFailed" ? "Failed" : Number(params.response?.status);
    if (status === "Failed" || status >= 400) {
      const elapsed = Math.max(0, Math.round((params.timestamp - request.start) * 1000));
      add(failures, request.method + " · " + status + " · " + elapsed + " ms");
    }
  });

  return {
    begin() { origin = URL.parse(wc.getURL())?.origin; },
    reset() { origin = undefined; clear(); },
    read(kind: "console" | "network") {
      const lines = kind === "console" ? errors : failures;
      return { text: lines.join("\n") || "No errors recorded during this inspection." };
    },
  };
}

export async function captureTab(wc: WebContents, check: () => void, viewport: Viewport): Promise<BrowserResult & { capture?: Capture }> {
  const safe = async () => {
    check();
    const blocked = await wc.executeJavaScriptInIsolatedWorld(1001, [{ code: `
      !!document.querySelector('iframe,frame,object,embed,input[type=password],input[autocomplete^="cc-"],input[autocomplete="one-time-code"]')
    ` }]);
    check();
    return blocked === false;
  };
  const unavailable = { error: true, text: "Capture unavailable. Use a page snapshot instead." };
  if (!await safe()) return unavailable;
  const image = await wc.capturePage(undefined, { stayHidden: true, stayAwake: true });
  if (image.isEmpty() || !await safe()) return unavailable;
  const { width, height } = image.getSize();
  const scale = Math.min(1, 1440 / Math.max(width, height));
  const scaled = scale === 1 ? image : image.resize({ width: Math.round(width * scale), height: Math.round(height * scale) });
  const bytes = scaled.toJPEG(78);
  if (bytes.length > 1_000_000) return unavailable;
  const capture = { id: crypto.randomUUID(), viewport, ...scaled.getSize() };
  const text = "Tab screenshot " + capture.width + " × " + capture.height + " pixels. screenshotId: " + capture.id;
  return { text, jpeg: bytes.toString("base64"), capture };
}
