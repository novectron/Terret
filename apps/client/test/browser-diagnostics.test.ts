import { EventEmitter } from "node:events";
import { expect, it } from "vitest";
import { pageDiagnostics } from "../src/main/browser/diagnostics.ts";

it("keeps only bounded failure metadata from the approved page and period", () => {
  let url = "https://example.org";
  const inspector = new EventEmitter();
  const records = pageDiagnostics({ debugger: inspector, isDestroyed: () => false, getURL: () => url } as unknown as Electron.WebContents);
  function failure() {
    inspector.emit("message", {}, "Network.requestWillBeSent", {
      requestId: "test", timestamp: 1, request: { method: "GET", url: url + "/private-marker", postData: "private-marker" },
    });
    inspector.emit("message", {}, "Network.responseReceived", {
      requestId: "test", timestamp: 1.05, response: { status: 503, statusText: "private-marker" },
    });
    inspector.emit("message", {}, "Runtime.consoleAPICalled", { type: "error", args: [{ value: "private-marker" }] });
  }
  failure();
  records.begin();
  expect(records.read("network").text).not.toContain("503");
  failure();
  expect(records.read("network").text).toBe("GET · 503 · 50 ms");
  expect(records.read("console").text).toBe("error at line 1");
  url = "https://example.net";
  failure();
  expect(records.read("network").text).toBe("GET · 503 · 50 ms");
  records.reset();
  failure();
  expect(records.read("console").text).not.toContain("line 1");
  records.begin();
  for (let i = 0; i < 40; i++) failure();
  expect(records.read("network").text.split("\n")).toHaveLength(30);
});
