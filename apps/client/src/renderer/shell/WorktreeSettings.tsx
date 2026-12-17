import { useRequest } from "../state/use-request.ts";
import type { ResultOf } from "@terret/protocol";
import { Ellipsis } from "lucide-react";
import { useState } from "react";
import { useConnection } from "../state/connection.ts";
import { draftStore } from "../state/composer-drafts.ts";
import { useWorkspace } from "../state/workspace.ts";
import { Popover } from "../ui/Popover.tsx";

export function WorktreeSettings({ projectId }: { projectId: string }) {
  return <Popover align="end" width={280} trigger={({ open, toggle }) =>
    <button type="button" className="chip" title="Worktree settings" aria-label="Worktree settings" aria-expanded={open}
      onClick={toggle}><Ellipsis size={14} /></button>}>
    {() => <WorktreeFields projectId={projectId} />}
  </Popover>;
}

function WorktreeFields({ projectId }: { projectId: string }) {
  const client = useConnection(s => s.client);
  const options = draftStore(s => s.launch.worktree);
  const updateDraft = useWorkspace(s => s.updateDraft);
  const [branches, setBranches] = useState<ResultOf<"project.branches">>();
  const [error, setError] = useState("");
  useRequest([client, projectId], () => client ? client.request("project.branches", { projectId }) : undefined,
    rows => { setBranches(rows); setError(""); }, setError);

  const current = branches?.find(b => b.current)?.ref;
  const base = options?.baseBranch;
  return <div className="worktree-fields">
    <label>Base branch
      <select value={base ?? current ?? ""} disabled={!branches} onChange={e =>
        updateDraft({ worktree: { ...options, baseBranch: e.target.value || undefined } })}>
        {!current && <option value="">{branches ? "Current checkout (detached HEAD)" : "Current checkout"}</option>}
        {base && branches && !branches.some(b => b.ref === base) && <option value={base} disabled>Base branch no longer exists</option>}
        {(["refs/heads/", "refs/remotes/"] as const).map(prefix => {
          const group = branches?.filter(b => b.ref.startsWith(prefix));
          return !!group?.length && <optgroup key={prefix} label={prefix === "refs/heads/" ? "Local branches" : "Remote branches"}>
            {group.map(b => <option key={b.ref} value={b.ref}>{b.ref.slice(prefix.length)}{b.current ? " (current)" : ""}</option>)}
          </optgroup>;
        })}
      </select>
    </label>
    {error && <span role="alert">{error}</span>}
    <label>New branch name
      <input value={options?.branchName ?? ""} placeholder="Automatic branch name" spellCheck={false} onChange={e =>
        updateDraft({ worktree: { ...options, branchName: e.target.value || undefined } })} />
    </label>
  </div>;
}
