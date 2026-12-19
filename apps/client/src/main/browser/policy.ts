import type { BrowserOperation } from "@terret/protocol";

export type Target = { role: string; name: string; type: string; autocomplete: string; sensitiveForm: boolean };
const sensitive = /password|passcode|one.time.code|verification.code|security.code|credit.card|card.number|\bcvv\b|\bcvc\b|\botp\b|\bcc-|payment|\bpin\b|secret|api.key/i;
const manual = /\b(pay|purchase|buy|checkout|place order|transfer funds|send money|confirm order)\b/i;
const consequence = /\b(save|delete|send|share|remove|publish|submit|order|update|confirm|create|post|sign|subscribe|apply|checkout|pay|buy|purchase|transfer|upload|download)\b/i;

export function privateField(target: Target) {
  return ["password", "file", "hidden"].includes(target.type) || sensitive.test(target.name + " " + target.autocomplete);
}

export function interactionPolicy(operation: BrowserOperation, target: Target) {
  const key = operation.op === "press_key" && operation.args.key;
  if (privateField(target) || manual.test(target.name)) return "manual";
  if (operation.op === "type") return target.role === "textbox" || target.role === "searchbox" ? "allow" : "manual";
  if (operation.op === "hover" || (key && key !== "Enter" && key !== "Space")) return "allow";
  if (target.sensitiveForm) return "manual";
  if (operation.op === "drag" || consequence.test(target.name)) return "ask";
  if (["link", "textbox", "searchbox"].includes(target.role) && !key) return "allow";
  return "ask";
}

export function cleanText(value: string) {
  return value.replace(/https?:\/\/[^\s]+/gi, "[link]").replace(/\b(?:bearer|password|secret|token|api.key)\s*[:= ]\s*\S+/gi, "[private]")
    .replace(/[\w-]{32,}/g, "[private]").replace(/[\u0000-\u001f]/g, " ").slice(0, 240);
}
