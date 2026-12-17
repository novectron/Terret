import { ChevronDown, GitBranch } from "lucide-react";
import { useState } from "react";
import type { ParamsOf, ResultOf, SessionSummary } from "@terret/protocol";
import { useConnection } from "../state/connection.ts";
import { useRequest } from "../state/use-request.ts";
import { Button, FormRow, Sheet, SheetActions, Switch } from "../ui/primitives.tsx";
import { Menu, Popover } from "../ui/Popover.tsx";
import { ExternalLink } from "../ui/ExternalLink.tsx";
import { useAction } from "../ui/use-action.ts";
import { hasActiveStatus } from "./session-availability.ts";

type Status = NonNullable<ResultOf<"git.status">>;
type Checkout = ParamsOf<"git.push">;
type Operation = "push" | "pull" | "fetch" | "pr";
const labels = { push: "Push", pull: "Pull", fetch: "Fetch", pr: "Create pull request" };

export function GitActions({ session, revision, changed }: { session: SessionSummary; revision: number; changed(): void }) {
  const client = useConnection(s => s.client);
  const [selected, select] = useState<string>();
  const [state, setState] = useState<Status | null>();
  const [dialog, show] = useState<{ operation: Operation; checkout: Checkout; published: boolean }>();
  const [notice, report] = useState("");
  const [error, fail] = useState("");
  useRequest([client, session.id, session.cwd, revision, selected, session.status], () =>
    client?.request("git.status", { sessionId: session.id, remote: selected }), status => {
      setState(status);
      fail("");
    }, message => { fail(message); setState(undefined); });
  if (error && !dialog) return <p role="alert" className="sheet-error">{error} <Button onClick={() => { select(undefined); changed(); }}>Retry</Button></p>;
  const idle = !session.busy && !hasActiveStatus(session.status);
  const open = (operation: Operation) => {
    if (!state?.branch || !state.head || !state.remote || !state.destination || !state.targetId) return;
    const { branch, head, remote, destination, targetId, published } = state;
    report("");
    show({ operation, checkout: { sessionId: session.id, branch, head, remote, destination, targetId }, published });
  };
  return <>
    {state && <div className="git-row">
      <GitBranch size={14} />
      <span title={state.branch ?? "Detached HEAD"}>{state.branch ?? "Detached HEAD"}</span>
      {state.remote ? <select aria-label="Git remote" value={state.remote} disabled={!idle}
        onChange={e => { select(e.target.value); report(""); setState(undefined); }}>
        {state.remotes.map(remote => <option key={remote}>{remote}</option>)}
      </select> : <small>No remote</small>}
      {state.ahead !== null && <small title="Ahead / behind the last fetched remote branch">↑{state.ahead} ↓{state.behind}</small>}
      {state.remote && state.head && state.branch && <Popover align="end" trigger={({ toggle }) =>
        <Button disabled={!idle} onClick={toggle} title={idle ? undefined : "Wait for the turn to finish"}>Git <ChevronDown size={12} /></Button>}>
        {close => <Menu<Operation> role="menu" items={[
          { id: "fetch", label: "Fetch…" }, { id: "push", label: "Push…" },
          { id: "pull", label: "Pull…", disabled: !state.tracks, description: !state.tracks ? "Choose the tracked remote first" : undefined },
          ...(state.github ? [{ id: "pr" as const, label: "Create pull request…" }] : []),
        ]} onSelect={id => { close(); open(id); }} />}
      </Popover>}
    </div>}
    {notice && <p role="status" className="team-meta">{notice}</p>}
    {dialog && <GitSheet {...dialog} close={message => { show(undefined); report(message ?? ""); changed(); }} />}
  </>;
}

function GitSheet({ operation, checkout, published, close }: {
  operation: Operation; checkout: Checkout; published: boolean; close(message?: string): void;
}) {
  const client = useConnection(s => s.client);
  const { act, error, pending, setError } = useAction();
  const [pr, update] = useState<ResultOf<"git.pullRequest">>();
  const [draft, setDraft] = useState(true);
  const [pushed, setPushed] = useState(published);
  const { branch, remote, destination, head } = checkout;
  const upstream = remote + "/" + destination;
  const creating = operation === "pr";
  useRequest([client], () => creating ? client?.request("git.pullRequest", checkout) : undefined, update, setError);
  async function submit() {
    if (!client) return;
    if (creating) {
      if (!pr) return;
      if (!pushed) {
        const status = await client.request("git.push", checkout);
        setPushed(status.published);
        return;
      }
      const { repository, title, base, body } = pr;
      const existing = await client.request("git.createPullRequest", { ...checkout, repository, title, base, body, draft });
      update({ ...pr, existing });
    } else {
      const status = await client.request(`git.${operation}`, checkout);
      close(operation === "pull" && status.head === head ? "Already up to date." : labels[operation] + " completed.");
    }
  }
  const ready = !creating || pr && (!pushed || pr.title.trim() && pr.base.trim() && pr.base !== destination);
  return <Sheet title={pr?.existing ? "Pull request" : labels[operation]} onClose={() => close()} busy={pending} confirm={!pr?.existing}>
    <p className="sheet-text selectable git-target">{operation === "pull" ? upstream + " → " + branch : operation === "fetch" ?
      "Fetch updates from " + remote + " without changing local files." : branch + " (" + head.slice(0, 8) + ") → " + upstream}</p>
    {operation === "pull" && <p className="sheet-text">Fast-forward only. The checkout must be clean.</p>}
    {operation === "push" && <p className="sheet-text">Only committed changes on this branch will be published.</p>}
    {creating && (!pr ? !error && <p role="status">Checking GitHub…</p> : <>
      <p className="sheet-text selectable git-target">{pr.repository}</p>
      {pr.existing ? <ExternalLink href={pr.existing.url}>Open pull request #{pr.existing.number}</ExternalLink> :
        <div className="form-group">
          <FormRow label="Base branch"><input className="request-input" value={pr.base} disabled={pending}
            onChange={e => update({ ...pr, base: e.target.value })} /></FormRow>
          <FormRow label="Title" stacked><input className="request-input" value={pr.title} maxLength={256} disabled={pending}
            onChange={e => update({ ...pr, title: e.target.value })} /></FormRow>
          <FormRow label="Description" stacked><textarea className="request-input pr-description" rows={5} value={pr.body} maxLength={65536} disabled={pending}
            onChange={e => update({ ...pr, body: e.target.value })} /></FormRow>
          <FormRow label="Draft"><Switch aria-label="Draft" checked={draft} disabled={pending} onChange={e => setDraft(e.target.checked)} /></FormRow>
        </div>}
    </>)}
    {error && <p role="alert" className="sheet-error">{error}</p>}
    {!pr?.existing && <SheetActions><Button variant="filled" disabled={!client || !ready || pending} onClick={() => void act(submit)}>
      {pending ? "Working…" : creating && !pushed ? "Push branch first" : labels[operation]}
    </Button></SheetActions>}
  </Sheet>;
}
