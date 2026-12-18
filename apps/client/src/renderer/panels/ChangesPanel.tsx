import { Findings } from "./Findings.tsx";
import { PrivatePath } from "../ui/Disclosure.tsx";
import { useRequest } from "../state/use-request.ts";
import { hasRunningTurn } from "@terret/protocol";
import type { DiffResult, FileStat, ParamsOf, ResultOf, TeamSubmission } from "@terret/protocol";
import { Columns2, GitCompare, RefreshCw } from "lucide-react";
import { useMemo, useState } from "react";
import { useConnection } from "../state/connection.ts";
import { useSessionView } from "../state/session-view.ts";
import { useUi } from "../state/ui.ts";
import { useWorkspace } from "../state/workspace.ts";
import { ChangedFiles } from "./ChangedFiles.tsx";
import type { DiffLayout } from "../ui/diff-lines.ts";
import { Button, IconButton } from "../ui/primitives.tsx";
import { useTeams } from "../state/teams.ts";
import { FileViewer } from "./FileViewer.tsx";
import { CommitFiles, useLastCommit } from "./CommitFiles.tsx";
import { RevisionFiles } from "./RevisionFiles.tsx";
import { BaseBranchPicker } from "./BaseBranchPicker.tsx";
import { DeliveryActions } from "./DeliveryActions.tsx";
import { GitActions } from "./GitActions.tsx";
import { ReviewAction } from "./ReviewAction.tsx";
import { changedTurns } from "./changed-turns.ts";
import { changesKey, showSessionChanges, type ChangesTarget } from "./changes-target.ts";

type ChangeOption = { target: ChangesTarget; label: string; description?: string };

type Revision = { teamId: string; submission: TeamSubmission };
export function ChangesPanel({ file, revision }: { file?: ParamsOf<"team.readFileRef">; revision?: Revision }) {
  const selected = useWorkspace(s => s.selectedSessionId);
  const revisionFile = useUi(s => s.panelTab === "files" && s.file?.sessionId === revision?.submission.author && !!s.file);
  if (revision && revisionFile) return <>
    <Button onClick={() => useUi.getState().openPanel("changes")}>Back to review</Button>
    <FileViewer sessionId={revision.submission.author} /></>;
  return file ? <ReferencedFile key={JSON.stringify(file)} file={file} /> : <SessionChanges key={revision?.submission.id ?? selected} revision={revision} />;
}

function ReferencedFile({ file }: { file: ParamsOf<"team.readFileRef"> }) {
  const client = useConnection(s => s.client);
  const [result, setResult] = useState<ResultOf<"team.readFileRef">>();
  const [error, setError] = useState("");
  useRequest([client, file], () => client?.request("team.readFileRef", file), setResult, setError);
  return <div className="changes-file">
    <div className="changes-file-head"><strong className="changes-path selectable"><PrivatePath path={file.path} /></strong></div>
    {error ? <p role="alert" className="panel-empty is-error">{error}</p> : !result ? <p className="panel-empty deferred-status">Loading…</p> :
      result.text === null ? <p className="changes-binary">Binary file</p> :
      <><pre className="diff-body selectable">{result.text}</pre>{result.truncated && <p className="team-meta">This preview is truncated.</p>}</>}
  </div>;
}

function SessionChanges({ revision }: { revision?: Revision }) {
  const client = useConnection((s) => s.client);
  const selected = useWorkspace(s => s.selectedSessionId);
  const sessionId = revision?.submission.author ?? selected;
  const session = useWorkspace((s) => (sessionId ? s.sessions[sessionId] : undefined));
  const catalog = useWorkspace(s => session && s.catalog(session.harness, session.cwd));
  const view = useSessionView((s) => (s.sessionId === sessionId ? s.view : null));
  const changesTarget = useUi(s => s.changesTarget);
  const markers = useSessionView(s => s.history?.turns);
  const changes = view?.turnChanges;
  const turns = useMemo(() => changes && markers ? changedTurns(changes, markers) : [], [changes, markers]);
  const teams = useTeams(s => s.teams);
  const integrated = useConnection(s => s.settings?.integrations.enabled);
  const nativeTeam = integrated && session?.team ? Object.values(teams).find(t => t.detail.members.some(m => m.sessionId === sessionId)) : undefined;
  const revisions = revision ? [revision] : (nativeTeam?.detail.tasks ?? []).flatMap(t => t.submission?.revisionId && t.submission.author === sessionId ?
    [{ teamId: nativeTeam!.detail.id, submission: t.submission }] : []);
  const [reviewSource, setReviewSource] = useState<string>();
  const lastCommit = useLastCommit(sessionId);
  const [refresh, setRefresh] = useState(0);
  const [layout, setLayout] = useState<DiffLayout>(() => sessionStorage.getItem("terret.diff-layout") === "split" ? "split" : "unified");
  const [bases, setBases] = useState<ResultOf<"diff.bases">>();
  const [basesError, setBasesError] = useState("");
  const [picked, setPicked] = useState<string>();
  const base = picked ?? bases?.defaultRef ?? "";
  useRequest([client, sessionId, session?.cwd, refresh], () => {
    if (!client || !sessionId) return;
    setBasesError("");
    return client.request("diff.bases", { sessionId });
  }, setBases, setBasesError);

  if (!sessionId || (!session && !revision)) return <p className="panel-empty">Select a session to see its changes.</p>;
  const options: ChangeOption[] = revisions.map((r, i) => ({
    target: { kind: "revision", submissionId: r.submission.id },
    label: revisions.length === 1 ? "Submitted changes" : "Submission " + (i + 1),
    description: "Revision " + r.submission.revisionId?.slice(0, 8) + " compared with where the task started",
  }));
  if (revision?.submission.turnId && !turns.some(t => t.turnId === revision.submission.turnId)) {
    options.push({ target: { kind: "turn", turnId: revision.submission.turnId }, label: "Submitting turn" });
  }
  const turnOptions = turns.map((t, i): ChangeOption => ({
    target: { kind: "turn", turnId: t.turnId }, label: "Turn " + (i + 1) + ": " + t.label.slice(0, 60),
  }));
  options.push(...turnOptions);
  if (!revision && lastCommit) options.push({ target: { kind: "commit", commit: lastCommit.commit }, label: "Commit " + lastCommit.commit.slice(0, 8) });
  const all: ChangeOption = { target: { kind: "uncommitted" }, label: "All uncommitted changes" };
  options.push(all);
  if (bases) options.push({ target: { kind: "index" }, label: "Against staged index" });
  if (bases?.refs.length) options.push({ target: { kind: "base" }, label: "Against base branch" });
  const optionKey = (option: ChangeOption) => changesKey(sessionId, option.target);
  const source = revision ? reviewSource : changesTarget;
  const current = options.find(option => optionKey(option) === source) ?? (revision ? options[0]! : turnOptions.at(-1) ?? all);
  const { target } = current;
  const activeRevision = target.kind === "revision" ? revisions.find(r => r.submission.id === target.submissionId)! : undefined;
  const composerId = !revision && session && !session.nativeGone ? sessionId : undefined;
  return (
    <div className="changes">
      {!revision && session && bases && !session.team && !session.teamMember && !session.archived && !session.nativeGone && !view?.cliAttached &&
        <GitActions key={session.cwd} session={session} revision={refresh} changed={() => setRefresh(r => r + 1)} />}
      <div className="changes-toolbar">
        <select className="changes-select" aria-label="Which changes" value={optionKey(current)}
          onChange={e => {
            const option = options[e.currentTarget.selectedIndex]!;
            if (revision) setReviewSource(optionKey(option));
            else showSessionChanges(sessionId, option.target);
          }}>
          {options.map(option => <option key={optionKey(option)} value={optionKey(option)} title={option.description}>{option.label}</option>)}
        </select>
        {!revision && session && !view?.cliAttached && <ReviewAction selection={target.kind === "revision" ? undefined : target.kind === "base" ? { kind: "base", ref: base } :
          target.kind === "commit" || target.kind === "turn" ? target : { kind: target.kind }} session={session} available={catalog?.nativeReview} reviewTargets={catalog?.reviewTargets} reviewEffort={catalog?.reviewEffort} prOptions={catalog?.prReview} refs={bases?.refs ?? []} base={base} againstBase={target.kind === "base"} />}
        {!revision && bases?.checkedOut && target.kind !== "uncommitted" && <Button disabled={!view || hasRunningTurn(view)} onClick={() => showSessionChanges(sessionId, { kind: "uncommitted" })}>Commit…</Button>}
        {!revision && session && !session.team && !session.teamMember && !session.archived && !session.nativeGone && !view?.cliAttached &&
          <DeliveryActions key={session.id} session={session} repo={!!bases?.refs.length} changed={() => setRefresh(r => r + 1)} />}
        <IconButton icon={Columns2} label="Show changes side by side" size={14} active={layout === "split"} onClick={() => {
          const value = layout === "split" ? "unified" : "split";
          setLayout(value);
          sessionStorage.setItem("terret.diff-layout", value);
        }} />
        <IconButton icon={RefreshCw} label="Refresh" size={14} onClick={() => setRefresh((r) => r + 1)} />
      </div>
      {target.kind === "base" && bases?.refs.length ? <label className="changes-base">Base branch
        <BaseBranchPicker refs={bases.refs} value={base} onChange={setPicked} />
      </label> : null}
      {basesError && <p role="alert" className="panel-empty is-error">{basesError}</p>}
      {!revision && session && !session.teamMember && <Findings sessionId={session.id} refresh={refresh} />}
      {activeRevision ? <RevisionFiles key={activeRevision.submission.id} teamId={activeRevision.teamId} id={activeRevision.submission.id}
        refresh={refresh} layout={layout} sessionId={composerId} fileSessionId={sessionId} /> :
        target.kind === "revision" ? null :
        target.kind === "base" && !base ? <p className="panel-empty">No base branch available.</p> :
        <SessionDiff key={JSON.stringify([optionKey(current), target.kind === "base" && base])}
          sessionId={sessionId} target={target} base={base} turnStats={target.kind === "turn" ? view?.turnChanges[target.turnId] : undefined} revision={refresh} layout={layout} cwd={session?.cwd ?? ""} composerId={composerId} canCommit={!revision} refresh={() => setRefresh(r => r + 1)} />}
    </div>
  );
}

function SessionDiff({ sessionId, target, base, turnStats, revision, layout, cwd, composerId, canCommit, refresh }: {
  sessionId: string; target: Exclude<ChangesTarget, { kind: "revision" }>; base: string; turnStats?: FileStat[]; revision: number; layout: DiffLayout; cwd: string; composerId?: string; canCommit: boolean; refresh(): void;
}) {
  const client = useConnection(s => s.client);
  const [result, setResult] = useState<DiffResult>();
  const [error, setError] = useState("");
  const ref = target.kind === "base" ? base : "";
  // A completed checkpoint changes the turn stats.
  useRequest([client, sessionId, cwd, changesKey(sessionId, target), ref, turnStats, revision], () => {
    if (!client) return;
    setError("");
    if (target.kind === "commit") return client.request("diff.commit", { sessionId, commit: target.commit });
    if (target.kind === "turn") return client.request("diff.turn", { sessionId, turnId: target.turnId });
    if (target.kind === "base") return client.request("diff.workingTree", { sessionId, target: { kind: "base", ref } });
    return client.request("diff.workingTree", { sessionId, target: { kind: target.kind } });
  }, setResult, setError);
  if (error) return <p role="alert" className="panel-empty is-error">{error}</p>;
  if (!result) return <p className="panel-empty deferred-status">Loading…</p>;
  return <>
    {result.concurrent && <p className="panel-empty">This turn may include changes by others working in the same folder.</p>}
    {!result.files.length && <div className="panel-empty"><GitCompare size={20} strokeWidth={1.5} />
      <p>{target.kind === "index" ? "The working tree matches the staged index." : target.kind === "base" ? "The working tree matches the merge base." :
        target.kind === "uncommitted" ? "No uncommitted changes, or this folder isn't a git repository." : "This turn didn't change any files."}</p>
    </div>}
    {target.kind === "uncommitted" && canCommit && result.commitSelection ? <CommitFiles selection={result.commitSelection} files={result.files} cwd={cwd} layout={layout} sessionId={sessionId} refresh={refresh} /> :
      <ChangedFiles files={result.files} cwd={cwd} layout={layout} sessionId={composerId} fileSessionId={sessionId} />}
    {result.truncated && <p className="panel-empty">Showing {result.files.length} files. The list is truncated.</p>}
  </>;
}
