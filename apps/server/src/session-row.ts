import type { NewSessionRow } from "@terret/store";

const defaults = { nativeId: null, coreTextSource: null, usage: null, worktree: null, archived: false };
type Fields = Pick<NewSessionRow, keyof typeof defaults>;

export function newSessionRow(fields: Omit<NewSessionRow, keyof Fields> & Partial<Fields>): NewSessionRow {
  return { ...defaults, ...fields };
}
