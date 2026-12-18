import { chatScopes, CHATS_PROJECT_ID, type HarnessInfo, type ResultOf, type ReviewSelection, type SessionSummary } from "@terret/protocol";
import { useState, type ReactNode } from "react";
import { useWorkspace, useCatalog } from "../state/workspace.ts";
import { effectiveCapabilities } from "../state/effective-capabilities.ts";
import { useConnection } from "../state/connection.ts";
import { useRequest } from "../state/use-request.ts";
import { Button, FormRow, Sheet, SheetActions } from "../ui/primitives.tsx";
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
      {selector}
      <FormRow label="Reviewer"><select aria-label="Reviewer" value={harness} onChange={e => {
        choose(e.target.value); setModel(""); setEffort(""); confirm("");
      }}>{reviewers.map(h => <option key={h.id} value={h.id}>{h.displayName}</option>)}</select></FormRow>
      <FormRow label="Model"><select aria-label="Model" value={chosen?.id ?? ""} onChange={e => { setModel(e.target.value); setEffort(""); }}>
        <option value="">Agent default</option>{catalog?.models.map(m => <option key={m.id} value={m.id} disabled={m.creditGated}>{m.label}</option>)}
      </select></FormRow>
      {!!levels.length && <FormRow label="Effort"><select aria-label="Effort" value={effort} onChange={e => setEffort(e.target.value)}>
        <option value="">Agent default</option>{levels.map(m => <option key={m.id} value={m.id}>{m.label}</option>)}
      </select></FormRow>}
      <FormRow label="Instructions" stacked><textarea className="request-input" rows={2} value={instructions}
        onChange={e => edit(e.target.value)} placeholder="Optional focus for this review" /></FormRow>
      <FormRow label="Selected changes" help={selection.kind + (preview ? " · " + preview.digest.slice(0, 10) : "")}>
        <Button onClick={() => refresh(n => n + 1)}>Refresh</Button>
      </FormRow>
      {preview && <div className="sheet-note selectable">
        {preview.paths.length ? preview.paths.join(", ") : "No text changes to review."}
        {preview.omissions.map((text, i) => <div key={i}>Partial coverage · {text}</div>)}
      </div>}
      <p className="sheet-note">Cross-chat access · {chatScopes[scope]}</p>
      {readOnly ? <p className="sheet-note">Read-only access will be verified before sending.</p> :
        <label className="composer-warning"><input type="checkbox" checked={consent === approval}
          onChange={e => confirm(e.target.checked ? approval : "")} /> This reviewer may edit the working folder. I allow this review to proceed.</label>}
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
