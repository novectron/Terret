import { HarnessLogo } from "../ui/HarnessLogo.tsx";
import { Menu, Popover } from "../ui/Popover.tsx";
import { ChevronDown, FileDiff, LockKeyhole, MessagesSquare, RefreshCw } from "lucide-react";
import { chatScopes, CHATS_PROJECT_ID, type HarnessInfo, type ResultOf, type ReviewSelection, type SessionSummary } from "@terret/protocol";
import { useState, type ReactNode } from "react";
import { useWorkspace, useCatalog } from "../state/workspace.ts";
import { effectiveCapabilities } from "../state/effective-capabilities.ts";
import { useConnection } from "../state/connection.ts";
import { useRequest } from "../state/use-request.ts";
import { Button, FormRow, IconButton, Sheet, SheetActions } from "../ui/primitives.tsx";
import { useAction } from "../ui/use-action.ts";

export const lastReview = { native: false, harness: "", model: "", effort: "" };

export function availableReviewers(session: SessionSummary) {
  if (session.teamMember || session.team || session.archived || session.projectId === CHATS_PROJECT_ID ||
      !useConnection.getState().settings?.integrations.enabled) return [];
  const state = useWorkspace.getState();
  return state.harnesses.filter(h => effectiveCapabilities(h).terretTools && state.probes[h.id]?.installed !== false);
}

export function IndependentReview({ session, selection, reviewers, selector, close }: {
  session: SessionSummary; selection: ReviewSelection; reviewers: HarnessInfo[]; selector: ReactNode; close(): void;
}) {
  const client = useConnection(s => s.client);
  const scope = useConnection(s => s.settings?.integrations.chatAccess ?? "off");
  const [harness, choose] = useState(reviewers.find(h => h.id === lastReview.harness)?.id ?? reviewers[0]?.id ?? "");
  const [model, setModel] = useState(harness === lastReview.harness ? lastReview.model : "");
  const [effort, setEffort] = useState(harness === lastReview.harness ? lastReview.effort : "");
  const [instructions, edit] = useState("");
  const [consent, confirm] = useState("");
  const [revision, refresh] = useState(0);
  const [preview, show] = useState<ResultOf<"review.preview">>();
  const { act, pending, error, setError } = useAction();
  const info = useCatalog(harness, session.cwd, !!harness);
  const catalog = info?.catalog;
  const readOnly = catalog?.modes.some(m => m.id === "read-only" && !m.disabledReason);
  const chosen = catalog?.models.find(m => m.id === model);
  const levels = (chosen ?? catalog?.models.find(m => m.isDefault))?.efforts ?? [];
  const sessionId = session.id;
  const target = selection.kind === "base" ? "Changes against " + selection.ref.replace(/^refs\/(heads|remotes)\//, "")
    : selection.kind === "commit" ? "Commit " + selection.commit.slice(0, 8)
    : selection.kind === "turn" ? "Turn changes" : selection.kind === "index" ? "Unstaged changes" : "Uncommitted changes";
  const key = JSON.stringify([sessionId, selection]);
  useRequest([client, key, revision], () => {
    show(undefined);
    setError("");
    return client?.request("review.preview", { sessionId, selection });
  }, show, setError);
  const approval = JSON.stringify([harness, model, effort, scope, preview?.digest]);
  const ready = client && catalog && preview?.paths.length && (readOnly || consent === approval) && reviewers.some(h => h.id === harness);
  return <Sheet title="Code review" confirm busy={pending} onClose={close}>
    <div className="code-review-form" inert={pending}>
      <div className="form-group">
        {selector}
        <FormRow label="Reviewer">
          <Popover align="end" width={240} trigger={({ open, toggle }) =>
            <Button aria-label="Reviewer" aria-haspopup="listbox" aria-expanded={open} onClick={toggle}>
              <HarnessLogo harness={harness} />{reviewers.find(h => h.id === harness)?.displayName ?? "Choose reviewer"}
              <ChevronDown size={12} />
            </Button>}>
            {close => <Menu header="Reviewer" items={reviewers.map(h => ({
              id: h.id, label: h.displayName, selected: harness === h.id, icon: <HarnessLogo harness={h.id} />,
            }))} onSelect={id => {
              if (id !== harness) { choose(id); setModel(""); setEffort(""); confirm(""); }
              close();
            }} />}
          </Popover>
        </FormRow>
        <FormRow label="Model"><select aria-label="Model" value={chosen?.id ?? ""} onChange={e => { setModel(e.target.value); setEffort(""); }}>
          <option value="">Agent default</option>{catalog?.models.map(m => <option key={m.id} value={m.id} disabled={m.creditGated}>{m.label}</option>)}
        </select></FormRow>
        {!!levels.length && <FormRow label="Effort"><select aria-label="Effort" value={effort} onChange={e => setEffort(e.target.value)}>
          <option value="">Agent default</option>{levels.map(m => <option key={m.id} value={m.id}>{m.label}</option>)}
        </select></FormRow>}
      </div>
      <div className="review-target">
        <FileDiff size={16} />
        <strong>{target}</strong>
        {preview && <code>{preview.digest.slice(0, 8)}</code>}
        <IconButton icon={RefreshCw} label="Refresh changes" size={14} onClick={() => refresh(n => n + 1)} />
      </div>
      {preview && <div className="review-coverage sheet-note selectable">
        {preview.paths.length ? preview.paths.map(path => <div key={path}>{path}</div>) : "No text changes to review."}
        {preview.omissions.map((text, i) => <div key={i}>Partial coverage · {text}</div>)}
      </div>}
      <textarea className="request-input review-instructions" aria-label="Instructions" rows={2} value={instructions}
        onChange={e => edit(e.target.value)} placeholder="What should the reviewer focus on? (optional)" />
      <div className="review-access">
        <div><MessagesSquare size={15} />Chat access · {chatScopes[scope]}</div>
        {readOnly ? <div><LockKeyhole size={15} />Read-only access will be verified before sending.</div> :
          <label className="sheet-checkbox">
            <input type="checkbox" checked={consent === approval} onChange={e => confirm(e.target.checked ? approval : "")} />
            <span>This reviewer may edit files. I agree to continue.</span>
          </label>}
      </div>
      {(error || info?.error) && <p className="sheet-error" role="alert">{error || info?.error}</p>}
      <SheetActions><Button variant="filled" disabled={pending || !ready} onClick={() => void act(async () => {
        if (!client || !ready || !preview) return;
        const reviewer = await client.request("review.start", { sessionId, selection, harness, instructions, scope,
          model: chosen?.id, effort: levels.find(e => e.id === effort)?.id, digest: preview.digest, allowWrites: !readOnly && consent === approval });
        Object.assign(lastReview, { native: false, harness, model, effort });
        close();
        useWorkspace.getState().select(reviewer.id);
      })}>Start review</Button></SheetActions>
    </div>
  </Sheet>;
}
