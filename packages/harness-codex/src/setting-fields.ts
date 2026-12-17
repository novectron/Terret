import type { NativeSettingDescriptor } from "@terret/protocol";

export const sandboxChoices = ["read-only", "workspace-write", "danger-full-access"] as const;
export const approvalChoices = ["untrusted", "on-request", "never"] as const;

type Entry = NativeSettingDescriptor & { project?: true };
const choices = (label: string, values: readonly string[]): Entry => ({ label, values: [...values] });
const field = (label: string, choices: "models" | "effort" | "serviceTiers"): Entry => ({ label, choices });
const rule = (label: string): Entry => ({ label, rules: true });
const memory = (label: string): Entry => ({ ...choices(label, ["true", "false"]), project: true });

const entries: Record<string, Entry> = {
  model: field("Model", "models"),
  model_reasoning_effort: field("Reasoning effort", "effort"),
  sandbox_mode: choices("Sandbox mode", sandboxChoices),
  approval_policy: choices("Approval policy", approvalChoices),
  model_reasoning_summary: choices("Reasoning summary", ["auto", "concise", "detailed", "none"]),
  service_tier: field("Service tier", "serviceTiers"),
  "execution.allow": rule("Allow commands"),
  "execution.ask": rule("Ask before running commands"),
  "execution.deny": rule("Deny commands"),
  "memories.use_memories": memory("Read saved memories"),
  "memories.generate_memories": memory("Generate memories"),
};

export const nativeSettings: Record<string, NativeSettingDescriptor> = Object.fromEntries(
  Object.entries(entries).map(([key, { project: _project, ...descriptor }]) => [key, descriptor]));
export const codexFields = Object.keys(entries);
export const settingChoices: Readonly<Partial<Record<string, readonly string[]>>> = Object.fromEntries(
  Object.entries(nativeSettings).flatMap(([key, d]) => d.values ? [[key, d.values]] : []));
export const projectFields = Object.entries(entries).flatMap(([key, d]) => d.project ? [key] : []);
