import { z } from "zod";
import type { PendingRequest, RequestResponse } from "./harness.ts";
import { ErrorCode, RpcError } from "./jsonrpc.ts";

const labels = { title: z.string().optional(), description: z.string().optional() };
const fieldSchema = z.union([
  z.strictObject({ ...labels, type: z.literal("boolean"), default: z.boolean().optional() }),
  z.strictObject({ ...labels, type: z.enum(["integer", "number"]), default: z.number().optional(),
    minimum: z.number().optional(), maximum: z.number().optional() }),
  z.strictObject({ ...labels, type: z.literal("string"), default: z.string().optional(),
    minLength: z.int().nonnegative().optional(), maxLength: z.int().nonnegative().optional(),
    format: z.enum(["email", "uri", "date", "date-time"]).optional() }),
  z.strictObject({ ...labels, type: z.literal("string"), default: z.string().optional(),
    enum: z.array(z.string()).nonempty(), enumNames: z.array(z.string()).optional() }),
  z.strictObject({ ...labels, type: z.literal("string"), default: z.string().optional(),
    oneOf: z.array(z.strictObject({ const: z.string(), title: z.string() })).nonempty() }),
]);

const formSchema = z.strictObject({
  ...labels, type: z.literal("object"), $schema: z.string().optional(), additionalProperties: z.boolean().optional(),
  properties: z.record(z.string(), fieldSchema), required: z.array(z.string()).optional(),
});

/** Keep the original schema on the wire. Unknown constraints must never disappear into an empty form. */
export function readMcpForm(raw: unknown) {
  if (raw && typeof raw === "object" && "properties" in raw && raw.properties && Object.hasOwn(raw.properties, "__proto__")) return null;
  const form = formSchema.safeParse(raw);
  if (!form.success) return null;
  const { properties, required = [] } = form.data;
  if (Object.hasOwn(properties, "") || required.some(name => !Object.hasOwn(properties, name))) return null;
  return Object.entries(properties).map(([name, spec]) => ({
    name, spec, required: required.includes(name),
    choices: "enum" in spec ? spec.enum.map((value, i) => ({ value, label: spec.enumNames?.[i] ?? value }))
      : "oneOf" in spec ? spec.oneOf.map(option => ({ value: option.const, label: option.title })) : undefined,
  }));
}

export type McpField = NonNullable<ReturnType<typeof readMcpForm>>[number];
export const ElicitationContent = z.record(z.string(), z.union([z.string(), z.number(), z.boolean()]));
export const McpBrowserUrl = z.url({ protocol: /^https?$/ }).regex(/^https?:\/\//i);

const formats = {
  email: z.email({ pattern: z.regexes.html5Email }),
  uri: z.url(),
  date: z.iso.date(),
  "date-time": z.iso.datetime({ offset: true }).regex(/T\d\d:\d\d:\d\d/),
};

function checkedAnswers(fields: McpField[], valueFor: (field: McpField) => unknown):
  { content: z.infer<typeof ElicitationContent> } | { error: string; field: string } {
  const answers: [string, string | number | boolean][] = [];
  for (const field of fields) {
    const { name, spec, required, choices } = field;
    const value = valueFor(field);
    const invalid = (reason: string) => ({ field: name, error: (spec.title || name) + ": " + reason });
    if (value === undefined) {
      if (required) return invalid("Enter a value.");
      continue;
    }
    if (choices) {
      if (typeof value !== "string" || !choices.some(choice => choice.value === value)) return invalid("Choose a listed option.");
    } else if (spec.type === "boolean") {
      if (typeof value !== "boolean") return invalid("Choose Yes or No.");
    } else if (spec.type === "number" || spec.type === "integer") {
      if (typeof value !== "number" || !Number.isFinite(value)) return invalid("Enter a number.");
      if (spec.type === "integer" && !Number.isSafeInteger(value)) return invalid("Enter a whole number in the supported range.");
      if (spec.minimum !== undefined && value < spec.minimum) return invalid(`Enter at least ${spec.minimum}.`);
      if (spec.maximum !== undefined && value > spec.maximum) return invalid(`Enter at most ${spec.maximum}.`);
    } else {
      if (typeof value !== "string" || (required && !value.length)) return invalid("Enter a value.");
      const length = [...value].length;
      if ("minLength" in spec && spec.minLength !== undefined && length < spec.minLength) return invalid(`Enter at least ${spec.minLength} characters.`);
      if ("maxLength" in spec && spec.maxLength !== undefined && length > spec.maxLength) return invalid(`Enter at most ${spec.maxLength} characters.`);
      if ("format" in spec && spec.format && (!formats[spec.format].safeParse(value).success || /\s/.test(value))) return invalid(`Enter a valid ${spec.format}.`);
    }
    answers.push([name, value]);
  }
  return { content: Object.fromEntries(answers) };
}

/** Only browser controls need decoding. Wire answers must already have their requested types. */
export function readMcpAnswers(fields: McpField[], values: { get(name: string): unknown }) {
  return checkedAnswers(fields, ({ name, spec, choices }) => {
    const raw = values.get(name);
    if (raw === null || raw === "") return undefined;
    if (typeof raw !== "string") return null;
    // A selected empty enum value is distinct from an unanswered control.
    if (choices) return choices.find((_, i) => String(i) === raw)?.value ?? null;
    if (spec.type === "boolean" && (raw === "true" || raw === "false")) return raw === "true";
    if ((spec.type === "number" || spec.type === "integer") && /^-?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(raw)) return Number(raw);
    return raw;
  });
}

/** Validate before releasing the pending request so the person can correct a rejected answer. */
export function validateMcpResponse(request: PendingRequest, response: RequestResponse): void {
  if (request.kind !== "mcp_elicitation" || request.mode !== "form") return;
  if (response.kind === "decision" && response.decision === "allow") {
    throw new RpcError(ErrorCode.InvalidParams, "Submit the MCP form with its answers to accept it.");
  }
  if (response.kind !== "elicitation" || response.action !== "accept") return;
  const fields = readMcpForm(request.schema);
  if (!fields) throw new RpcError(ErrorCode.InvalidParams, "Terret cannot validate this MCP form's schema.");
  const { content } = response;
  if (!content || typeof content !== "object" || Array.isArray(content)) {
    throw new RpcError(ErrorCode.InvalidParams, "Submit an object containing the MCP form answers.");
  }
  const names = new Set(fields.map(field => field.name));
  const extra = Object.keys(content).find(name => !names.has(name));
  if (extra !== undefined) throw new RpcError(ErrorCode.InvalidParams, `Unknown MCP form field "${extra}".`);
  const result = checkedAnswers(fields, ({ name }) => Object.hasOwn(content, name) ? content[name] : undefined);
  if ("error" in result) throw new RpcError(ErrorCode.InvalidParams, result.error);
}
