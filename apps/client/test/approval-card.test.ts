import { PendingRequest } from "@terret/protocol";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { RequestCard } from "../src/renderer/transcript/RequestCard.tsx";

const command = { id: "r", turnId: "t", itemId: null, kind: "command", command: "git status", cwd: null };
const render = (fields: object) => renderToStaticMarkup(createElement(RequestCard, {
  request: PendingRequest.parse({ ...command, ...fields }), queued: 0, onRespond: async () => {},
}));

describe("approval cards", () => {
  it("shows denial with feedback alongside the two plain Claude choices", () => {
    const html = render({ choices: [{ id: "allow", label: "Allow once" }, { id: "deny", label: "Deny" }], denialFeedback: true });
    expect(html).toContain("Allow once");
    expect(html).toContain(">Deny<");
    expect(html).toContain("Deny with feedback");
    expect(html).not.toMatch(/Remember|settings|Always allow/);
  });

  it("renders only the ordered choices Codex supplied", () => {
    const html = render({ choices: [
      { id: "deny", label: "Decline" }, { id: "amendment-1", label: "Allow network access to example.test in future requests" },
    ] });
    expect(html).toMatch(/Decline.*Esc.*Allow network access to example.test/);
    expect(html).not.toMatch(/Allow once|session|Enter|Cancel|feedback/i);
  });

  it("names the delegated chat asking when its request shows in the parent (live finding)", () => {
    const html = renderToStaticMarkup(createElement(RequestCard, {
      request: PendingRequest.parse({ ...command, choices: [{ id: "allow", label: "Allow once" }] }), queued: 0, onRespond: async () => {},
      source: { title: "Explain the directory", harness: "claude", open: () => {} },
    }));
    expect(html).toContain("From delegated chat <strong>Explain the directory</strong>");
    expect(html).toContain("Open chat");
    expect(html).toMatch(/role="region" aria-labelledby="([^"]+)" aria-describedby="([^"]+)".*id="\2".*id="\1">Run this command/);
  });

});

it("abbreviates a file approval grant and affected path before disclosure", () => {
  const html = render({ kind: "file_change", choices: [{ id: "allow", label: "Allow" }], grantRoot: "C:/Users/Private Account/project",
    changes: [{ path: "C:/Users/Private Account/project/readme.md", movePath: null, kind: "add", diff: "" }] });
  expect(html).toContain("~/");
  expect(html).toContain("readme.md");
  expect(html).toContain("Show full path");
  expect(html).not.toContain("Private Account");
});
