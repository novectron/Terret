import { createContext, useContext, useSyncExternalStore } from "react";
import { create } from "zustand";

/** The row the reader was looking at: its key and its distance from the viewport top. */
type ReadingPosition = { key: string; offset: number; following: boolean };
type Chat = { open: Readonly<Record<string, boolean>> };

/** Keep disclosure choices for the most recently used chats. */
const MAX_CHATS = 100;

/**
 * Explicit open/closed choices per chat. A row without a choice uses its own default, so a turn
 * finishing can change the default without overriding what the user picked.
 */
export const useTranscriptState = create<{ chats: Readonly<Record<string, Chat>> }>(() => ({ chats: {} }));
const positions = new Map<string, ReadingPosition>();

export function setOpen(chatId: string, key: string, open: boolean) {
  useTranscriptState.setState(s => {
    const { [chatId]: chat, ...rest }: Record<string, Chat> = s.chats;
    if (chat?.open[key] === open) return s;
    const ids = Object.keys(rest);
    if (ids.length >= MAX_CHATS) delete rest[ids[0]!];
    return { chats: { ...rest, [chatId]: { open: { ...chat?.open, [key]: open } } } };
  });
}

export const openChoice = (chatId: string, key: string) => useTranscriptState.getState().chats[chatId]?.open[key];

export function rememberPosition(chatId: string, position: ReadingPosition) {
  positions.delete(chatId);
  positions.set(chatId, position);
  if (positions.size > MAX_CHATS) positions.delete(positions.keys().next().value!);
}
export const savedPosition = (chatId: string) => positions.get(chatId);

export const TranscriptIdContext = createContext("");

/** A chat's explicit choices. Static renders (previews, tests) read the same live state. */
export function useChoices(chatId: string) {
  const read = () => useTranscriptState.getState().chats[chatId]?.open;
  return useSyncExternalStore(useTranscriptState.subscribe, read, read);
}

/** A disclosure that survives its row unmounting and the chat being reopened. */
export function useOpen(key: string, fallback = false) {
  const chatId = useContext(TranscriptIdContext);
  const chosen = useChoices(chatId)?.[key];
  return [chosen ?? fallback, (next: boolean) => setOpen(chatId, key, next)] as const;
}
