import { z } from "zod";

export const chatScopes = {
  off: "Off", referenced: "Referenced chats only", project: "Current project", all: "All chats",
};
export const ChatScope = z.enum(["off", "referenced", "project", "all"]);
const id = z.string().min(1).max(512);
export const ChatReference = z.object({ id, title: z.string() });
export const SearchChats = z.object({
  query: z.string().trim().min(1).max(512), chatId: id.optional(), limit: z.number().int().min(1).max(25).optional(),
});
export const ReadChat = z.object({
  chatId: id, aroundMessageId: id.optional(), before: id.optional(), after: id.optional(),
  limit: z.number().int().min(1).max(50).optional(), offset: z.number().int().nonnegative().optional(),
});
export const ChatMessage = z.object({
  chatId: id, title: z.string(), harness: z.string(), messageId: id, time: z.number().nullable(),
  speaker: z.enum(["user", "assistant", "plan"]), turnId: z.string().nullable(), text: z.string(),
  nextOffset: z.number().int().optional(),
});
export const ChatResult = z.object({ messages: z.array(ChatMessage).max(50), more: z.boolean() });
export type ChatMessage = z.infer<typeof ChatMessage>;
