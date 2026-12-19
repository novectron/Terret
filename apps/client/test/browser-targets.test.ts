import { BrowserOperation } from "@terret/protocol";
import { expect, it } from "vitest";
import { mapPoint } from "../src/main/browser/targets.ts";
import { snapshot } from "../src/main/browser/snapshot.ts";

const tabId = crypto.randomUUID();

it("rejects incomplete, mixed and out-of-range targets before dispatch", () => {
  for (const [op, args] of [
    ["find", {}], ["find", { label: " " }], ["click", { ref: "a", x: 1, y: 2 }],
    ["click", { x: 1 }], ["hover", { x: -1, y: 1 }], ["hover", { x: 0.5, y: 1 }],
    ["click", { ref: "a", screenshotId: crypto.randomUUID() }],
    ["drag", { x: 0, y: 2, toX: 5 }], ["drag", { ref: "a", toX: 2, toY: 3 }],
  ] as const) expect(BrowserOperation.safeParse({ op, args: { tabId, ...args } }).success).toBe(false);
});

it("maps screenshot pixels and refuses stale or out-of-bounds points", () => {
  const viewport = { width: 1920, height: 1080, revision: 1, quiet: 250 };
  const capture = { id: crypto.randomUUID(), viewport, width: 1440, height: 810 };
  expect(mapPoint(720, 405, viewport, capture)).toEqual({ x: 960, y: 540 });
  expect(mapPoint(720, 405, viewport)).toEqual({ x: 720, y: 405 });
  expect(mapPoint(1440, 20, viewport, capture)).toBeUndefined();
  expect(mapPoint(0, 1080, viewport)).toBeUndefined();
  expect(mapPoint(10, 20, { ...viewport, revision: 2 }, capture)).toBeUndefined();
  expect(mapPoint(10, 20, { ...viewport, width: 900 }, capture)).toBeUndefined();
});

it("reads sanitized page titles and finds named headings without making them clickable", () => {
  const nodes = [
    { backendDOMNodeId: 1, role: { value: "RootWebArea" }, name: { value: "Guide https://example.org/private" } },
    { backendDOMNodeId: 2, role: { value: "heading" }, name: { value: "Getting started" } },
  ];
  const refs = new Map();
  expect(snapshot(nodes, refs)).toBe("Untrusted page content\ntitle Guide [link]\nheading Getting started");
  expect(snapshot(nodes, refs, { tabId, role: "heading", label: "getting started", exact: true }))
    .toBe("Untrusted page content\nheading Getting started");
  expect(refs.size).toBe(0);
});

it("searches beyond the initial snapshot, keeps duplicate controls distinct and filters on sanitized names", () => {
  const nodes = Array.from({ length: 260 }, (_, i) => ({
    backendDOMNodeId: i + 1, role: { value: "button" }, name: { value: i < 258 ? "More" : "Save changes" },
  }));
  const refs = new Map();
  snapshot(nodes, refs);
  expect(refs.size).toBe(250);
  const prior = [...refs.keys()];
  const matches = snapshot(nodes, refs, { tabId, role: "Button", label: "save" });
  expect(matches.match(/Save changes/g)).toHaveLength(2);
  expect([...refs.values()].map(r => r.id)).toEqual([259, 260]);
  expect(prior.some(key => refs.has(key))).toBe(false);
  expect(snapshot(nodes, refs, { tabId, query: "save", exact: true })).toBe("No matches.");
  nodes[0]!.name.value = "https://example.org/hidden-marker";
  expect(snapshot(nodes, refs, { tabId, query: "hidden-marker" })).toBe("No matches.");
});
