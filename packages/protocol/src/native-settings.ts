import { z } from "zod";

export const NativeContext = z.object({
  harness: z.string().min(1),
  projectId: z.string().min(1).optional(),
  sessionId: z.string().min(1).optional(),
});
export type NativeContext = z.infer<typeof NativeContext>;

export const NativeScope = z.enum(["user", "project", "local"]);
export type NativeScope = z.infer<typeof NativeScope>;
export const NativeKey = z.string().min(1);
export type NativeKey = z.infer<typeof NativeKey>;

export const NativeLayer = z.object({
  kind: z.literal("effective").optional(),
  label: z.string(),
  scope: NativeScope.optional(),
  file: z.string().optional(),
  version: z.string().optional(),
  note: z.string().optional(),
  values: z.record(z.string(), z.union([z.string(), z.array(z.string())])),
  overridden: z.record(z.string(), z.string()),
  editableKeys: z.array(NativeKey).optional(),
});
export type NativeLayer = z.infer<typeof NativeLayer>;

export const NativeEdit = z.object({
  scope: NativeScope, file: z.string().min(1), version: z.string().min(1), key: NativeKey,
  value: z.string().nullable(),
  ruleAction: z.enum(["add", "remove"]).optional(), model: z.string().trim().min(1).optional(),
}).superRefine((edit, ctx) => {
  if (edit.ruleAction && edit.value === null || edit.value !== null && edit.ruleAction !== "remove" && !edit.value.trim()) {
    ctx.addIssue({ code: "custom", message: "Choose a valid setting value." });
  }
});
export type NativeEdit = z.infer<typeof NativeEdit>;

export const NativeSettingsMethods = {
  "nativeSettings.read": { params: NativeContext, result: z.array(NativeLayer) },
  "nativeSettings.write": { params: NativeContext.extend({ edit: NativeEdit }), result: z.object({ message: z.string() }) },
};
