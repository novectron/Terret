import { readMcpAnswers, readMcpForm } from "@terret/protocol";
import { createElement, type MouseEvent } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { Elicitation } from "../src/renderer/transcript/Elicitation.tsx";
import * as ui from "../src/renderer/ui/primitives.tsx";

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const properties = {
  name: { type: "string", title: "Display name", minLength: 2, maxLength: 4 },
  count: { type: "integer", minimum: 0, maximum: 2, default: 0 },
  rate: { type: "number", minimum: -1, maximum: 1 },
  enabled: { type: "boolean", default: false },
  color: { type: "string", enum: ["R", "G"], enumNames: ["Red", "Green"], default: "G" },
  owner: { type: "string", oneOf: [{ const: "me", title: "My account" }] },
  empty: { type: "string", enum: [""] },
  email: { type: "string", format: "email" }, uri: { type: "string", format: "uri" },
  date: { type: "string", format: "date" }, time: { type: "string", format: "date-time" },
  note: { type: "string" },
};
const schema = { type: "object", properties, required: ["name", "enabled", "count", "owner"] };
const valid = { name: "🌱🌱", count: "0", rate: "-0.75", enabled: "false", color: "1", owner: "0", empty: "0",
  email: "me@example.org", uri: "urn:example:one", date: "2024-02-29", time: "2024-02-29T10:10:10+03:00", note: "" };
const fields = readMcpForm(schema)!;
const formData = (pairs: Record<string, string>) => {
  const values = new FormData();
  for (const [name, value] of Object.entries(pairs)) values.set(name, value);
  return values;
};

function card(raw: unknown, url?: string, busy = false) {
  const buttons = vi.spyOn(ui, "Button");
  const onRespond = vi.fn();
  let form!: ReturnType<typeof Elicitation>;
  function Render() {
    form = Elicitation({ busy, onRespond, request: { id: "r", kind: "mcp_elicitation", mode: url ? "url" : "form",
      server: "one", message: "Choose an account", turnId: null, itemId: null, reason: null, defaultToNo: false, schema: raw, url } });
    return form;
  }
  const html = renderToStaticMarkup(createElement(Render));
  return { html, onRespond, buttons: buttons.mock.calls.map(([button]) => button),
    submit(values: FormData) {
      // The node test renderer has no HTMLFormElement. Supply the browser's successful controls.
      vi.stubGlobal("FormData", class { constructor() { return values; } });
      form.props.onSubmit({ preventDefault() {}, currentTarget: {} });
    },
  };
}

it("renders the MCP controls and defaults and submits their typed wire values", () => {
  const { html, submit, onRespond } = card(schema);
  for (const type of ["number", "date", "url", "email", "text"]) expect(html).toContain(`type="${type}"`);
  for (const name of Object.keys(properties)) expect(html).toContain(`name="${name}"`);
  expect(html).toContain("Display name (required)");
  expect(html).toMatch(/<select name="enabled"[^>]*>.*value="false" selected="">No/);
  expect(html).toMatch(/<input required[^>]*name="name"/);
  expect(html).toMatch(/value="1" selected="">Green/);
  expect(html).toContain("My account");
  submit(formData(valid));
  expect(onRespond).toHaveBeenCalledWith({ kind: "elicitation", action: "accept", content: {
    name: valid.name, rate: -0.75, count: 0, enabled: false, color: "G", owner: "me", empty: "",
    email: valid.email, uri: valid.uri, date: valid.date, time: valid.time,
  } });
});

it("submits an explicit No and allows the optional boolean to return to unanswered", () => {
  const raw = { type: "object", properties: { enabled: { type: "boolean" }, optional: { type: "boolean" } }, required: ["enabled"] };
  const { html, submit, onRespond } = card(raw);
  expect(html).toMatch(/<select name="enabled" required/);
  expect(html).toMatch(/<select name="optional"[^>]*><option value="" selected="">Unanswered/);
  submit(formData({ enabled: "false", optional: "true" }));
  expect(onRespond).toHaveBeenLastCalledWith({ kind: "elicitation", action: "accept", content: { enabled: false, optional: true } });
  submit(formData({ enabled: "false", optional: "" }));
  expect(onRespond).toHaveBeenCalledWith({ kind: "elicitation", action: "accept", content: { enabled: false } });
});

it.each([
  ["name", "x"], ["name", "abcde"], ["count", "-1"], ["count", "3"], ["count", "0.5"],
  ["rate", "-1.01"], ["rate", "1.01"], ["rate", " "], ["rate", "NaN"], ["enabled", "anything"], ["color", "7"],
  ["date", "2023-02-29"], ["time", "2024-02-29T10:10"], ["email", "example.org"], ["uri", "relative/path"],
  ...schema.required.map(name => [name, ""]),
])("blocks an invalid %s value (%j)", (name, value) => {
  const values = formData({ ...valid, [name]: value });
  expect(readMcpAnswers(fields, values)).toMatchObject({ field: name, error: expect.any(String) });
  const { submit, onRespond } = card(schema);
  submit(values);
  expect(onRespond).not.toHaveBeenCalled();
});

it.each(["Cancel", "Decline"])("sends an explicit %s even on an unfilled required form", label => {
  const { buttons, onRespond } = card(schema);
  buttons.find(b => b.children === label)!.onClick!({} as MouseEvent<HTMLButtonElement>);
  expect(onRespond).toHaveBeenCalledWith({ kind: "elicitation", action: label.toLowerCase() });
});

it.each([undefined, { type: "object", properties: { valid: { type: "string" }, extra: { type: "array" } } },
  { type: "object", properties: { note: { type: "string", pattern: "^x" } } },
  { type: "object", properties: {}, required: ["absent"] }])("makes an unsupported request decline-only", raw => {
  const { buttons, html } = card(raw);
  expect(html).toContain("Choose an account");
  expect(html).toContain("can’t display this request");
  expect(buttons.map(b => b.children)).toEqual(["Decline"]);
});

it("offers Submit and Decline for a verification request mapped to an empty form", () => {
  const { buttons, submit, onRespond } = card({ type: "object", properties: {} });
  expect(buttons.map(b => b.children)).toEqual(["Cancel", "Decline", "Submit"]);
  expect(buttons.find(b => b.children === "Submit")?.disabled).toBe(false);
  submit(formData({}));
  expect(onRespond).toHaveBeenCalledWith({ kind: "elicitation", action: "accept", content: {} });
});

it("completes a browser request without form content", () => {
  const { html, submit, onRespond } = card(undefined, "https://example.org/");
  expect(html).toContain("Open link");
  submit(formData({}));
  expect(onRespond).toHaveBeenCalledWith({ kind: "elicitation", action: "accept" });
});

it("freezes elicitation inputs and submission while delivery is pending", () => {
  const { html, submit, onRespond } = card(schema, undefined, true);
  expect(html).toMatch(/<input[^>]*disabled[^>]*name="name"/);
  expect(html).toMatch(/<select name="enabled"[^>]*disabled/);
  expect(html).toMatch(/type="submit"[^>]*disabled/);
  submit(formData(valid));
  expect(onRespond).not.toHaveBeenCalled();
});
