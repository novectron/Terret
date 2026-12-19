import { z } from "zod";

export const ProjectMemoryMode = z.enum(["off", "propose", "automatic"]);
export const MemoryCategory = z.enum(["User", "Feedback", "Project", "Reference"]);
const id = z.uuid();
const version = z.string().min(1);
export const MemoryText = z.strictObject({
  category: MemoryCategory, title: z.string().trim().min(1).max(160).regex(/^[^\r\n]+$/),
  body: z.string().trim().min(1).max(32_000),
});
export type MemoryText = z.infer<typeof MemoryText>;
export const MemoryEntry = MemoryText.omit({ body: true }).extend({ id });
export type MemoryEntry = z.infer<typeof MemoryEntry>;
export const MemoryNote = MemoryText.extend({ id, version });
export type MemoryNote = z.infer<typeof MemoryNote>;
export const MemoryTarget = z.strictObject({ id, version });
export const MemoryWrite = MemoryText.extend({ id: id.optional(), version: version.optional() })
  .refine(v => !!v.id === !!v.version, "Supply both ID and version for updates.");
export const MemoryRead = z.strictObject({ id: id.optional(), offset: z.number().int().nonnegative().optional() });
export const MemoryChange = z.object({ id, before: MemoryNote.nullable(), after: MemoryText.nullable() });
export type MemoryChange = z.infer<typeof MemoryChange>;
const session = z.object({ sessionId: z.string() });
const ok = z.object({ ok: z.literal(true) });
export const ProjectMemoryMethods = {
  "memory.list": { params: session, result: z.object({ entries: z.array(MemoryEntry), invalid: z.array(z.string()) }) },
  "memory.read": { params: session.extend({ id }), result: MemoryNote },
  "memory.save": { params: session.extend({ note: MemoryWrite }), result: MemoryNote },
  "memory.delete": { params: session.extend(MemoryTarget.shape), result: ok },
  "memory.review": { params: session.extend({ id, action: z.enum(["accept", "dismiss"]), edit: MemoryText.optional(),
    reviewedVersion: version.optional() }), result: z.object({ conflict: MemoryNote.nullable() }) },
};
