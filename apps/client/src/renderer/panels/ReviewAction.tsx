import { IndependentReview, availableReviewers, lastReview } from "./IndependentReview.tsx";
import { useAction } from "../ui/use-action.ts";
import { CodeReview, ReviewEffort, type ReviewSelection, type HarnessCatalog, type ResultOf, type SessionSummary } from "@terret/protocol";
import { useId, useState } from "react";
import { useCatalog, useHarnessInfo, useWorkspace } from "../state/workspace.ts";
import { useSessionView } from "../state/session-view.ts";
import { useRequest } from "../state/use-request.ts";
import { useConnection } from "../state/connection.ts";
import { Button, FormRow, Sheet, SheetActions } from "../ui/primitives.tsx";
import { hasActiveStatus } from "./session-availability.ts";
import { BaseBranchPicker } from "./BaseBranchPicker.tsx";

const targets: Record<CodeReview["target"]["type"], string> = {
  uncommittedChanges: "Uncommitted changes", currentDiff: "Current diff", baseBranch: "Base branch", commit: "Commit", custom: "Custom instructions", path: "Path", pullRequest: "Pull request",
};

type Props = { selection?: ReviewSelection; session: SessionSummary; refs: string[]; base: string; againstBase: boolean; prOptions?: HarnessCatalog["prReview"] };

type ReviewCatalog = Pick<HarnessCatalog, "nativeReview" | "reviewTargets" | "prReview">;

function reviewOptions(session: SessionSummary, catalog?: ReviewCatalog | null) {
  if (!catalog?.nativeReview || session.team || session.teamMember || session.archived || session.nativeGone) return [];
  return (catalog.reviewTargets ?? []).filter(target => target !== "pullRequest" || catalog.prReview);
}

export function canReview(session: SessionSummary, catalog?: ReviewCatalog | null) {
  return reviewOptions(session, catalog).length > 0 || availableReviewers(session).length > 0;
}

export function reviewDisabled(session: SessionSummary) {
  return hasActiveStatus(session.status) || session.rateLimitResetAt !== 0 || session.limitResumeAt !== null;
}

export function SessionReviewSheet({ session, close }: { session: SessionSummary; close(): void }) {
  const client = useConnection(s => s.client);
  const current = useWorkspace(s => s.sessions[session.id] ?? session);
  const catalog = useCatalog(current.harness, current.cwd)?.catalog;
  const inCli = useSessionView(s => s.sessionId === current.id && !!s.view?.cliAttached);
  const [bases, setBases] = useState<ResultOf<"diff.bases">>();
  const options = reviewOptions(current, catalog);
  const needsBases = options.includes("baseBranch");
  useRequest([client, current.id, needsBases],
    () => needsBases ? client?.request("diff.bases", { sessionId: current.id }) : undefined, setBases, () => setBases(undefined));

  if (inCli || !canReview(current, catalog)) return null;
  return <ReviewSheet session={current} refs={bases?.refs ?? []} base={bases?.defaultRef ?? ""} againstBase={false}
    options={options}
    prOptions={catalog?.prReview} hasEffort={!!catalog?.reviewEffort} disabled={reviewDisabled(current)} close={close} />;
}

export function ReviewAction({ available, reviewTargets, reviewEffort, ...props }: Props & { available?: boolean; reviewTargets?: HarnessCatalog["reviewTargets"]; reviewEffort?: boolean }) {
  const { session } = props;
  const [open, setOpen] = useState(false);
  const options = reviewOptions(session, { nativeReview: available, reviewTargets, prReview: props.prOptions });
  if (!options.length && !availableReviewers(session).length) return null;
  const disabled = reviewDisabled(session);
  return <>
    <Button disabled={disabled} onClick={() => setOpen(true)}>Review</Button>
    {open && <ReviewSheet {...props} options={options} hasEffort={!!reviewEffort} disabled={disabled} close={() => setOpen(false)} />}
  </>;
}

function ReviewSheet({ session, selection, prOptions, refs, base, againstBase, options, hasEffort, disabled, close }: Props & {
  options: CodeReview["target"]["type"][]; hasEffort: boolean; disabled: boolean; close(): void;
}) {
  const reviewers = availableReviewers(session);
  const [native, setNative] = useState(!!options.length && (!reviewers.length || lastReview.native));
  const branchField = useId();
  const client = useConnection(s => s.client);
  const [type, setType] = useState<string>(againstBase && refs.includes(base) && options.includes("baseBranch") ? "baseBranch" : options[0]!);
  const [picked, setPicked] = useState<string>();
  const branch = picked ?? base;
  const [sha, setSha] = useState("");
  const [path, setPath] = useState("");
  const [instructions, setInstructions] = useState("");
  const effortOptions = useHarnessInfo(session.harness)?.capabilities.presentation?.reviewEffort;
  const [effort, setEffort] = useState(effortOptions?.default);
  const { pending: busy, error, act: perform } = useAction();
  const [number, setNumber] = useState("");
  const [action, setAction] = useState("review");
  const target = { type, branch, sha, path, instructions, number: Number(number), repository: prOptions?.repository,
    fix: action === "fix", comment: action === "comment" };
  const review = CodeReview.safeParse({ harness: session.harness, target, effort: hasEffort ? effort : undefined });
  const validBranch = type !== "baseBranch" || refs.includes(branch);
  const ready = review.success && validBranch && !disabled && !!client && !busy;
  async function submit() {
    if (!ready) return;
    await perform(async () => {
      await client.request("session.review", { sessionId: session.id, review: review.data });
      lastReview.native = true;
      close();
    });
  }
  const selector = !!reviewers.length && !!options.length && <FormRow label="Review type">
    <select aria-label="Review type" value={native ? "native" : "terret"} onChange={e => setNative(e.target.value === "native")}>
      <option value="terret">Terret Review</option><option value="native">Native Review</option>
    </select>
  </FormRow>;
  if (!native) return <IndependentReview session={session} reviewers={reviewers} selector={selector}
    selection={selection ?? { kind: "uncommitted" }} close={close} />;
  return <Sheet title="Code review" confirm busy={busy} onClose={close}>
    <form className="code-review-form" onSubmit={e => { e.preventDefault(); void submit(); }}>
      {selector}
      <FormRow label="Review target"><select value={type} disabled={busy} onChange={e => setType(e.target.value)}>
        {options.map(option => <option key={option} value={option} disabled={option === "baseBranch" && !refs.length}>{targets[option]}</option>)}
      </select></FormRow>
      {type === "baseBranch" && <FormRow label="Base branch" htmlFor={branchField}><BaseBranchPicker id={branchField} refs={refs} value={branch} disabled={busy} onChange={setPicked} /></FormRow>}
      {type === "pullRequest" && <>
        <FormRow label="Pull request number"><input className="request-input" type="number" min="1"
          value={number} disabled={busy} onChange={e => setNumber(e.target.value)} /></FormRow>
        <FormRow label="Target">{prOptions?.repository.replace(/^https:\/\/(?:github\.com\/)?/i, "")}{Number.isInteger(target.number) && target.number > 0 ? "#" + target.number : ""}</FormRow>
        <FormRow label="After review"><select value={action} disabled={busy} onChange={e => setAction(e.target.value)}>
          <option value="review">Show findings in chat</option>
          {prOptions?.fix && <option value="fix">Apply fixes to the working tree</option>}
          {prOptions?.comment && <option value="comment">Post inline comments to the PR</option>}
        </select></FormRow>
      </>}
      {type === "commit" && <FormRow label="Commit SHA" stacked><input className="request-input" value={sha} disabled={busy} onChange={e => setSha(e.target.value)} /></FormRow>}
      {type === "path" && <FormRow label="File or folder" stacked><input className="request-input" value={path} disabled={busy} onChange={e => setPath(e.target.value)} /></FormRow>}
      {type === "custom" && <FormRow label="Instructions" stacked><textarea className="request-input" rows={3} value={instructions} disabled={busy}
        onChange={e => setInstructions(e.target.value)} /></FormRow>}
      {hasEffort && !!effortOptions?.options.length && <FormRow label="Effort"><select value={effort} disabled={busy} onChange={e => setEffort(ReviewEffort.parse(e.target.value))}>
        {effortOptions.options.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
      </select></FormRow>}
      {!review.success && (type === "path" && path || type === "commit" && sha) && <p className="sheet-error">{review.error.issues[0]?.message}</p>}
      {error && <p role="alert" className="sheet-error">{error}</p>}
      <SheetActions><Button variant="filled" type="submit" disabled={!ready}>{busy ? "Starting…" : type === "pullRequest" && action === "comment" ? "Review and post comments" : "Start review"}</Button></SheetActions>
    </form>
  </Sheet>;
}
