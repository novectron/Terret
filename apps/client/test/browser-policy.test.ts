import { expect, it } from "vitest";
import { interactionPolicy, cleanText } from "../src/main/browser/policy.ts";

const args = { tabId: crypto.randomUUID(), ref: "button" };
const button = { role: "button", type: "submit", autocomplete: "", sensitiveForm: false, name: "Save changes" };

it("checks submissions by keyboard and mouse and hands sensitive steps to the user", () => {
  for (const action of [{ op: "click", args }, { op: "press_key", args: { ...args, key: "Enter" } }] as const) {
    expect(interactionPolicy(action, button)).toBe("ask");
    expect(interactionPolicy(action, { ...button, name: "Continue" })).toBe("ask");
    expect(interactionPolicy(action, { ...button, sensitiveForm: true })).toBe("manual");
    expect(interactionPolicy(action, { ...button, name: "Place order" })).toBe("manual");
  }
  for (const autocomplete of ["cc-number", "one-time-code", "current-password"]) {
    expect(interactionPolicy({ op: "type", args: { ...args, text: "test" } }, { ...button, role: "textbox", autocomplete })).toBe("manual");
  }
  expect(interactionPolicy({ op: "click", args }, { ...button, role: "link", name: "Documentation" })).toBe("allow");
  expect(cleanText("Read https://example.org/?q=marker")).not.toContain("marker");
});
