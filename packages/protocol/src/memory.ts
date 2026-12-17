import { z } from "zod";

const session = z.object({ sessionId: z.string() });
const file = session.extend({ id: z.string() });
export const InstructionFile = z.object({
  id: z.string(), scope: z.string(), path: z.string(),
  label: z.string().optional(), edit: z.object({ timing: z.string(), create: z.enum(["file", "with-parent"]).optional() }).optional(),
  memory: z.literal(true).optional(),
  loaded: z.boolean().optional(), reason: z.string().optional(),
  contents: z.enum(["inventory-only", "unavailable"]).optional(),
  globs: z.array(z.string()).optional(), importedBy: z.string().optional(),
});
export type InstructionFile = z.infer<typeof InstructionFile>;
export type InstructionSource = Pick<InstructionFile, "path" | "reason" | "globs" | "importedBy"> & { scope?: string };
export const FileRevision = z.object({ text: z.string(), version: z.string().nullable() });
export type FileRevision = z.infer<typeof FileRevision>;

export const MemoryStatus = z.object({ ready: z.boolean(), consolidatedThreads: z.number().int().nonnegative() });
export const MemoryControls = MemoryStatus.extend({ canReset: z.boolean(), canSetMode: z.boolean() });
export type MemoryControls = z.infer<typeof MemoryControls>;
export const MemoryAction = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("status") }), z.object({ kind: z.literal("reset"), confirmed: z.literal(true) }),
  z.object({ kind: z.literal("setMode"), mode: z.enum(["enabled", "disabled"]) }),
]);
export type MemoryAction = z.infer<typeof MemoryAction>;

export const MemoryMethods = {
  "instructions.list": { params: session, result: z.array(InstructionFile) },
  "instructions.read": { params: file, result: FileRevision },
  "instructions.save": { params: file.extend(FileRevision.shape), result: z.object({ saved: z.boolean(), revision: FileRevision }) },
  "session.memory": { params: session.extend({ action: MemoryAction }), result: MemoryControls.nullable() },
};
