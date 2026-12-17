import { useRequest } from "../state/use-request.ts";
import type { ResultOf, SessionSummary } from "@terret/protocol";
import { useId, useMemo, useState } from "react";
import { useConnection } from "../state/connection.ts";
import { useKeyedState } from "./use-keyed-state.ts";

type Preview = ResultOf<"session.worktreeRemoval">;

export function worktreeRemovalParams(preview: Preview | undefined, choice: boolean | undefined, removeClean: boolean) {
  const removeWorktree = !!preview && (choice ?? (removeClean && !preview.changes.count));
  return {
    removeWorktree,
    ...(removeWorktree && preview.users > 0 && { confirmedWorktreeUsers: preview.users }),
    ...(removeWorktree && preview.changes.count > 0 && { confirmedChanges: preview.changes.fingerprint }),
  };
}

/** A fresh sheet starts with the safe choice. Refreshing after a conflict clears any consent. */
export function useWorktreeRemoval(ownerId: string | undefined, removeClean: boolean) {
  const client = useConnection(s => s.client);
  const [revision, setRevision] = useState(0);
  const scope = useMemo(() => ({ client, ownerId, revision }), [client, ownerId, revision]);
  const [preview, setPreview] = useKeyedState<Preview | undefined>(scope, undefined);
  const [failed, setFailed] = useKeyedState(scope, false);
  const [choice, setChoice] = useKeyedState<boolean | undefined>(scope, undefined);
  useRequest([client, ownerId, revision], () => client && ownerId ? client.request("session.worktreeRemoval", { sessionId: ownerId }) : undefined,
    setPreview, () => setFailed(true));
  const params = worktreeRemovalParams(preview, choice, removeClean);
  return {
    preview, failed, remove: params.removeWorktree, setChoice,
    loading: !!ownerId && preview === undefined && !failed,
    params: ownerId ? params : {},
    refresh: () => setRevision(n => n + 1),
  };
}

export function WorktreeRemoval({ tree, removal, busy }: {
  tree: NonNullable<SessionSummary["worktree"]>; removal: ReturnType<typeof useWorktreeRemoval>; busy: boolean;
}) {
  const { preview, failed, remove } = removal;
  const ignoredId = useId();
  if (!preview) return <p className="sheet-text sheet-note" role="status">{failed
    ? "Terret couldn’t check the folder. It will be kept."
    : preview === null ? "The worktree folder has already been removed." : "Checking for uncommitted changes…"}</p>;
  const { count, ignored } = preview.changes;
  return <>
    <label className="sheet-text sheet-checkbox">
      <input type="checkbox" checked={remove} disabled={busy} aria-describedby={ignored.length ? ignoredId : undefined}
        onChange={e => removal.setChoice(e.target.checked)} />
      {count ? `Remove the folder and discard changes to ${count} ${count === 1 ? "file" : "files"}` : "Remove the worktree folder"}
    </label>
    {ignored.length > 0 && <p id={ignoredId} className="sheet-text sheet-note">Includes {ignored.length === 1 ? "the ignored file" : "ignored files"} <code>{ignored.slice(0, 3).join(", ")}</code>{ignored.length > 3 && ` and ${ignored.length - 3} more`}.</p>}
    {ignored.length > 3 && <details className="sheet-text sheet-note"><summary>All ignored files</summary><code>{ignored.join(", ")}</code></details>}
    <p className="sheet-text sheet-note">The branch <code>{tree.branch}</code> is kept.</p>
    {preview.users > 0 && <p className="sheet-text sheet-note">{preview.users} other {preview.users === 1 ? "session uses" : "sessions use"} this folder. Removing it will leave {preview.users === 1 ? "that session" : "those sessions"} without a working folder.</p>}
  </>;
}
