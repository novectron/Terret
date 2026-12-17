import { errorText } from "../../shared/error-text.ts";
import { hasRunningTurn, type DiffResult, type FileChange, type ResultOf } from "@terret/protocol";
import { useMemo } from "react";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import { draftStore } from "../state/composer-drafts.ts";
import { useConnection } from "../state/connection.ts";
import { showSessionChanges } from "./changes-target.ts";
import { useDisplayPath } from "../ui/path-display.ts";
import { useSessionView } from "../state/session-view.ts";
import { Button } from "../ui/primitives.tsx";
import { ChangedFiles } from "./ChangedFiles.tsx";
import { relativePath } from "../transcript/labels.ts";
import type { DiffLayout } from "../ui/diff-lines.ts";

type CommitDraft = { message: string; choices: Record<string, boolean>; pending?: boolean; error?: string; result?: ResultOf<"diff.commitFiles"> };
const empty: CommitDraft = { message: "", choices: {} };
const useCommits = create<Record<string, CommitDraft>>(() => ({}));
const useRetired = create<Record<string, string[]>>()(persist(() => ({}), { name: "terret.retired-reviews" }));
function update(id: string, fields: Partial<CommitDraft>) {
  useCommits.setState(s => ({ [id]: { ...empty, ...s[id], ...fields } }));
}

export function useLastCommit(id?: string | null) {
  return useCommits(s => id ? s[id]?.result : undefined);
}

export function selectedFiles(files: FileChange[], cwd: string, reviewed: Set<string>, choices: Record<string, boolean>) {
  return files.filter(file => choices[file.path] ?? [file.path, file.movePath].some(p => p && reviewed.has(relativePath(p, cwd))));
}

export function CommitFiles({ sessionId, files, cwd, layout, selection, refresh }: {
  sessionId: string; files: FileChange[]; cwd: string; layout: DiffLayout; selection: NonNullable<DiffResult["commitSelection"]>; refresh(): void;
}) {
  const client = useConnection(s => s.client);
  const view = useSessionView(s => s.sessionId === sessionId ? s.view : undefined);
  const sent = useSessionView(s => s.sessionId === sessionId ? s.history?.reviews : undefined);
  const displayPath = useDisplayPath(true);
  const comments = draftStore(s => s.drafts[sessionId]?.reviewComments);
  const draft = useCommits(s => s[sessionId] ?? empty);
  const reviews = useMemo(() => {
    const refs = (paths: string[], ...ids: string[]) => paths.map(path =>
      ({ path, keys: ids.map(id => JSON.stringify([id, path])) }));
    const all = comments?.flatMap(c => refs(c.paths, c.id)) ?? [];
    for (const [itemId, comments] of Object.entries(sent ?? {})) {
      for (const c of comments) all.push(...refs(c.paths, itemId, ...(c.id !== undefined ? [c.id] : [])));
    }
    return all;
  }, [comments, sent]);
  const retired = new Set(useRetired(s => s[sessionId]));
  const reviewed = new Set(reviews.filter(r => !r.keys.some(key => retired.has(key))).map(r => r.path));
  const paths = new Set(selection.paths);
  const eligible = files.filter(file => paths.has(file.path) && (!file.movePath || paths.has(file.movePath)));
  const selected = selectedFiles(eligible, cwd, reviewed, draft.choices);
  const busy = !view || hasRunningTurn(view);
  async function commit() {
    if (!client || busy || useCommits.getState()[sessionId]?.pending) return;
    update(sessionId, { pending: true, error: "" });
    try {
      const paths = selected.flatMap(f => f.movePath ? [f.path, f.movePath] : [f.path]);
      const result = await client.request("diff.commitFiles", { sessionId, message: draft.message, paths, base: { branch: selection.branch, head: selection.head } });
      const committed = new Set(result.paths.map(path => relativePath(path, cwd)));
      for (const review of reviews.filter(r => committed.has(r.path))) {
        for (const key of review.keys) retired.add(key);
      }
      useRetired.setState({ [sessionId]: [...retired] });
      update(sessionId, { message: "", choices: {}, result });
      refresh();
    } catch (err) { update(sessionId, { error: errorText(err) }); }
    finally { update(sessionId, { pending: false }); }
  }
  return <>
    {draft.error && <pre role="alert" className="commit-output sheet-error selectable">{draft.error}</pre>}
    {draft.result && <details open>
      <summary>Committed {draft.result.commit.slice(0, 8)}</summary><pre className="commit-output selectable">{draft.result.output}</pre>
      <Button onClick={() => showSessionChanges(sessionId, { kind: "commit", commit: draft.result!.commit })}>Open commit diff</Button></details>}
    <ChangedFiles files={files} cwd={cwd} layout={layout} sessionId={sessionId} selection={file => eligible.includes(file) &&
      <input type="checkbox" checked={selected.includes(file)} disabled={draft.pending}
        aria-label={"Include " + displayPath(relativePath(file.path, cwd)) + " in commit"} onChange={e =>
          update(sessionId, { choices: { ...draft.choices, [file.path]: e.target.checked } })} />} />
    {eligible.length > 0 && <div className="commit-form">
      <span className="team-meta" title={selection.head ?? undefined}>Commit to {selection.branch} · {selection.head?.slice(0, 8) ?? "First commit"}</span>
      <textarea rows={2} className="request-input" aria-label="Commit message" placeholder="Commit message" disabled={draft.pending}
        value={draft.message} onChange={e => update(sessionId, { message: e.target.value })} />
      <Button variant="gray" disabled={!selected.length || !draft.message.trim() || busy || draft.pending || !client} onClick={() => void commit()}>
        {draft.pending ? "Committing…" : "Commit selected files (" + selected.length + ")"}</Button>
      {busy && <span className="team-meta">Committing is available when the turn finishes.</span>}
    </div>}
  </>;
}
