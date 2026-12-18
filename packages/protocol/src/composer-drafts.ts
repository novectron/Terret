import { ChatReference } from "./chat-context.ts";
import { z } from "zod";
import { GoalBudget } from "./goals.ts";
import { CommandOption, HarnessId, InputPart } from "./harness.ts";
import { Workspace } from "./session-defaults.ts";
import { SessionDraft } from "./sessions.ts";

export const DraftWorktree = z.object({
  baseBranch: z.string().optional(),
  branchName: z.string().optional(),
});

export const Continuation = z.object({
  sourceId: z.string().min(1), cwd: z.string().min(1), requestId: z.uuid(),
  reset: z.number().nullable(), held: z.number().nullable(),
  schedules: z.array(z.object({ id: z.string(), nextDue: z.number(), title: z.string(), pause: z.boolean() })),
});
export type Continuation = z.infer<typeof Continuation>;

export const DraftLaunch = SessionDraft.partial().extend({
  effort: SessionDraft.shape.effort.unwrap().optional(),
  continuation: Continuation.optional(),
  harnessChosen: z.literal(true).optional(),
  projectId: z.string().nullable(), harness: HarnessId, workspace: Workspace.optional(), worktree: DraftWorktree.optional(),
});
export type DraftLaunch = z.infer<typeof DraftLaunch>;

const [text, image, document, file, skill] = InputPart.options;
const DraftAttachment = z.object({ id: z.string().min(1), part: z.discriminatedUnion("type", [image, document, file, skill]) });
export const DraftContent = z.object({
  text: z.string(),
  terminalSelections: z.array(z.object({ text: z.string() })).optional(),
  quotes: z.array(z.object({ text: z.string(), reply: z.string().optional() })).optional(),
  chats: z.array(ChatReference).max(20).optional(),
  findings: z.array(z.object({ reviewer: z.string(), id: z.uuid(), title: z.string(), text: z.string() })).optional(),
  reviewComments: z.array(z.object({ id: z.string(), paths: z.array(z.string()), label: z.string(), text: z.string() })).optional(),
  attachments: z.array(DraftAttachment),
  mentions: z.record(z.string(), z.string()),
  skill: skill.optional(),
  picked: z.object({ cwd: z.string().nullable(), command: CommandOption }).optional(),
  commandIntent: z.object({ prefix: z.string(), source: z.enum(["literal", "restored", "chosen"]) }).optional(),
  plan: text.optional(),
});
export type DraftContent = z.infer<typeof DraftContent>;

export const RecalledPrompt = DraftContent.pick({ text: true, picked: true, commandIntent: true, mentions: true });
export type RecalledPrompt = z.infer<typeof RecalledPrompt>;

export const SavedDraft = DraftContent.extend({
  launch: DraftLaunch.optional(),
  goal: z.object({ id: z.uuid(), objective: z.string().min(1), tokenBudget: GoalBudget.optional() }).optional(),
});
export type SavedDraft = z.infer<typeof SavedDraft>;
export const DraftChange = z.object({ id: z.string().min(1), draft: SavedDraft.nullable() });
export type DraftChange = z.infer<typeof DraftChange>;

export const DraftSave = DraftChange.extend({
  fields: z.array(SavedDraft.keyof()),
  attachmentEdits: z.array(z.object({ id: z.string(), value: DraftAttachment.nullable() })).optional(),
}).refine(edit => !edit.fields.includes("attachments") || !!edit.attachmentEdits?.length,
  { message: "Attachment saves require attachmentEdits.", path: ["attachmentEdits"] });
export type DraftSave = z.infer<typeof DraftSave>;
export const COMPOSER_EDITOR_MAX_BYTES = 1024 * 1024;
export const EditorEdit = z.object({
  token: z.uuid(), text: z.string(), original: z.string(), intent: DraftContent.shape.commandIntent,
});
export type EditorEdit = z.infer<typeof EditorEdit>;
export const blankDraft: SavedDraft = { text: "", attachments: [], mentions: {} };

/** Concurrent composers own only the fields they edited, including explicit clears. */
export function mergeDraft(base: SavedDraft | null, edit: DraftSave): SavedDraft | null {
  const merged = { ...(base ?? blankDraft) };
  for (const field of edit.fields) {
    if (field === "attachments") {
      if (!edit.attachmentEdits?.length) throw new Error("Attachment saves require attachmentEdits.");
      const byId = new Map(merged.attachments.map(a => [a.id, a]));
      for (const { id, value } of edit.attachmentEdits) {
        if (value) byId.set(id, value);
        else byId.delete(id);
      }
      // Keep the composer's order (including prepended queued input) when it knows every surviving chip.
      const ordered = (edit.draft?.attachments ?? []).map(a => a.id).filter(id => byId.has(id));
      merged.attachments = ordered.length === byId.size ? ordered.map(id => byId.get(id)!) : [...byId.values()];
    } else Object.assign(merged, { [field]: (edit.draft ?? blankDraft)[field] });
  }
  const draft = SavedDraft.parse(merged);
  return JSON.stringify(draft) === JSON.stringify(blankDraft) ? null : draft;
}
