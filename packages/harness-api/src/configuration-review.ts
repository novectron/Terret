import { HookDefinition } from "@terret/protocol";
import { createHmac, randomBytes } from "node:crypto";

const reviewKey = randomBytes(32);
export const reviewVersion = (data: unknown) => createHmac("sha256", reviewKey).update(JSON.stringify(data)).digest("hex");

/** Shell arguments and parent directories can contain private data. */
export function hookExecutable(command?: string) {
  const match = /^\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s"';&|<>()]+))(?=\s|$|[;&|])/.exec(command ?? "");
  const path = match?.[1] ?? match?.[2] ?? match?.[3] ?? "";
  // A quoted first word is only a program when it is a path; otherwise it is data, such as a PowerShell string.
  if (match && !match[3] && !/[/\\]/.test(path)) return "Command hook";
  if (/^\w+=/.test(path) || path.includes(":") && !/^[a-z]:[/\\]/i.test(path)) return "Command hook";
  const file = path.split(/[/\\]/).at(-1) ?? "";
  // A name with spaces is shown only when it ends like a program, so a quoted path cannot leak a sentence.
  return /^[\p{L}\p{N}_.-]+$/u.test(file) || /^[\p{L}\p{N}_.-][\p{L}\p{N}_. -]*\.(?:exe|cmd|bat|com|ps1|sh|js|mjs|cjs|py)$/iu.test(file)
    ? file : "Command hook";
}

/** Native hook options can contain fields that the desktop editor never sends back. */
export function editableHook(raw: Record<string, unknown>) {
  const schema = HookDefinition.options.find(option => option.shape.type.value === raw.type);
  if (!schema) return;
  const fields = Object.fromEntries(Object.entries(raw).filter(([key]) => Object.hasOwn(schema.shape, key)));
  return schema.safeParse(fields).data;
}

export function replaceHookFields(raw: Record<string, unknown>, next: HookDefinition): Record<string, unknown> {
  if (raw.type !== next.type) return next;
  const schema = HookDefinition.options.find(option => option.shape.type.value === next.type)!;
  const retained = Object.fromEntries(Object.entries(raw).filter(([key]) => !Object.hasOwn(schema.shape, key)));
  return { ...retained, ...next };
}
