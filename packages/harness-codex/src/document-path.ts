import { insideFolder } from "@terret/platform";
import { accessSync, constants, existsSync, realpathSync, statSync } from "node:fs";
import type { SessionConfig } from "@terret/harness-api";
import { checkAttachmentSize, documentMediaType, type DocumentInput } from "@terret/protocol";

import { CodexRpcError } from "./rpc.ts";

export type DocumentCopies = Map<string, (() => void) | undefined>;

/** A re-edited native mention can already point to another session's managed copy. */
export function retainMention(path: string, copies: DocumentCopies, store?: NonNullable<SessionConfig["documents"]>["copies"]) {
  if (!store || !existsSync(path)) return;
  const canonical = realpathSync(path);
  if (copies.has(canonical)) return;
  const rollback = store.retain(canonical);
  if (rollback) copies.set(canonical, rollback);
}

/** Resolve against the thread's actual cwd, which can differ from the draft project for a worktree. */
export function documentPath(part: DocumentInput, cwd: string, copies: DocumentCopies, store?: NonNullable<SessionConfig["documents"]>["copies"]): string {
  if (documentMediaType(part.name) !== part.mediaType) throw new Error(`The document type does not match ${part.name}.`);
  const path = realpathSync(part.path);
  const size = statSync(path);
  if (!size.isFile()) throw new Error(`Cannot attach ${part.name}. Choose a local file.`);
  checkAttachmentSize(part.name, size.size);
  const root = realpathSync(cwd);
  if (insideFolder(root, path)) {
    accessSync(path, constants.R_OK);
    retainMention(path, copies, store);
    return path;
  }
  try {
    if (!store) throw new Error("No document copy store is configured");
    const copied = store.copy(path, part.name, root);
    const previous = copies.get(copied.path);
    copies.set(copied.path, () => {
      copied.release();
      previous?.();
    });
    return copied.path;
  } catch {
    throw new Error(`Cannot attach ${part.name}. Codex needs a readable copy in the session folder, and Terret could not create it.`);
  }
}

type DispatchOutcome = "accepted" | "rejected" | "unknown";

export function dispatchFailure(sent: boolean, error: unknown): DispatchOutcome {
  return !sent || error instanceof CodexRpcError ? "rejected" : "unknown";
}

export function finishDocumentCopies(copies: DocumentCopies, outcome: DispatchOutcome) {
  // History can still report the client message after a lost reply. Keep its referenced file.
  if (outcome === "rejected") for (const rollback of copies.values()) rollback?.();
  copies.clear();
}
