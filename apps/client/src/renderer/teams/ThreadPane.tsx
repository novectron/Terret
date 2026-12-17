import type { MessageRef } from "@terret/acf-agent";
import type { TeamDecision, TeamDetail, TeamMessage, TeamThread } from "@terret/protocol";
import { CornerUpLeft, Hash, Info, LockKeyhole, Pin } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { useConnection } from "../state/connection.ts";
import { queuedRefresh } from "../state/queued-refresh.ts";
import { Markdown } from "../transcript/Markdown.tsx";
import { Button, IconButton } from "../ui/primitives.tsx";
import { useHarnessColors } from "../ui/harness-colors.ts";
import { decisionText, finalAnswer } from "./review.ts";
import { PostRefs } from "./PostRefs.tsx";
import { arbitration, disputedFinding, ruledBy } from "./decision-view.ts";
import { MemberInitial, threadName } from "./TeamBits.tsx";
import { ThreadMenu } from "./ThreadList.tsx";
import { TeamComposer } from "./TeamComposer.tsx";

const messagePageSize = 100;

function useThreadMessages(teamId: string, thread: string) {
  const client = useConnection(s => s.client)!;
  const [messages, setMessages] = useState<TeamMessage[] | null>(null);
  const [error, setError] = useState("");
  const [historyError, setHistoryError] = useState<{ message: string; through?: number }>();
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [target, setTarget] = useState<number>();
  const retry = useRef<() => void>(() => {});
  const older = useRef<(through?: number) => Promise<void>>(async () => {});
  useEffect(() => {
    let after: number | undefined, oldest: number | undefined, paging = false;
    setMessages(null);
    setError("");
    setLoadingOlder(false);
    setHistoryError(undefined);
    const queue = queuedRefresh(async () => {
      if (after === undefined) {
        const page: TeamMessage[] = await client.request("team.readThread", { teamId, thread, before: Number.MAX_SAFE_INTEGER, limit: messagePageSize });
        if (!queue.active) return;
        after = page.at(-1)?.number ?? 0;
        oldest = page[0]?.number;
        setMessages(page);
      } else {
        for (;;) {
          const page: TeamMessage[] = await client.request("team.readThread", { teamId, thread, after, limit: messagePageSize });
          if (!queue.active) return;
          if (page.length) {
            after = page.at(-1)!.number;
            oldest ??= page[0]!.number;
            setMessages(prev => [...prev ?? [], ...page]);
          }
          if (page.length < messagePageSize) break;
        }
      }
      setError("");
    }, setError);
    older.current = async through => {
      if (paging || oldest === undefined || oldest <= 1) return;
      paging = true;
      setHistoryError(undefined);
      setLoadingOlder(true);
      try {
        do {
          const page: TeamMessage[] = await client.request("team.readThread", { teamId, thread, before: oldest, limit: messagePageSize });
          if (!queue.active || !page.length) break;
          oldest = page[0]!.number;
          setMessages(prev => [...page, ...prev ?? []]);
        } while (through !== undefined && oldest > through);
        if (queue.active && through !== undefined) setTarget(through);
      } catch (err) {
        if (queue.active) setHistoryError({ message: err instanceof Error ? err.message : String(err), through });
      } finally {
        paging = false;
        if (queue.active) setLoadingOlder(false);
      }
    };
    retry.current = queue.refresh;
    const offs = [client.on("team.updated", p => { if (p.teamId === teamId) void queue.refresh(); })];
    void queue.refresh();
    return () => { queue.dispose(); offs.forEach(off => off()); };
  }, [client, teamId, thread]);
  return { messages, error, retry, historyError, older, loadingOlder, target, clearTarget: () => setTarget(undefined) };
}

export function ThreadPane({ team, thread, harness, decisions, draft, change, openThread, openDecision, openFile, generalFocus, composerRef }: {
  team: TeamDetail; thread: TeamThread; harness?: string; decisions: TeamDecision[]; draft: string; change(text: string): void;
  openThread(name: string): void; openDecision(id: string): void; openFile(number: number, path: string): void;
  composerRef: RefObject<HTMLTextAreaElement | null>;
  generalFocus?: { target: "goal" | "answer" };
}) {
  const colors = useHarnessColors(harness);
  const { messages, error, retry, historyError, older, loadingOlder, target, clearTarget } = useThreadMessages(team.id, thread.name);
  const loaded = !!messages;
  const [replyRef, reply] = useState<string | null>(null);
  const byNumber = useMemo(() => new Map(messages?.map(m => [m.number, m])), [messages]);
  const scroller = useRef<HTMLDivElement>(null);
  const goalTarget = useRef<HTMLElement>(null);
  const answerTarget = useRef<HTMLElement>(null);
  const follow = useRef(true);
  const writable = !thread.dm && !thread.closed;
  const answer = thread.name === "general" ? finalAnswer(team, decisions) : undefined;
  const dispute = decisions.find(d => d.kind === "dispute" && d.thread === thread.name);
  const finding = dispute && disputedFinding(team, dispute);
  function openRef(post: TeamMessage, ref: MessageRef) {
    switch (ref.kind) {
      case "thread": return openThread(ref.name);
      case "decision": return openDecision(ref.id);
      case "file": return openFile(post.number, ref.path);
      case "message":
        follow.current = false;
        if (byNumber.has(ref.number)) highlight(ref.number);
        else void older.current(ref.number);
        return;
    }
  }
  function highlight(number: number) {
    const post = scroller.current?.querySelector<HTMLElement>("#post-" + number);
    post?.classList.remove("team-reference-highlight");
    post?.scrollIntoView({ block: "center", behavior: "instant" });
    post?.focus({ preventScroll: true });
    post?.classList.add("team-reference-highlight");
  }
  useLayoutEffect(() => {
    if (target !== undefined) { highlight(target); clearTarget(); }
  }, [target, clearTarget]);
  useLayoutEffect(() => {
    if (follow.current && scroller.current) scroller.current.scrollTop = scroller.current.scrollHeight;
  }, [messages, answer?.id]);
  useLayoutEffect(() => {
    if (!generalFocus || thread.name !== "general") return;
    const target = (generalFocus.target === "goal" ? goalTarget : answerTarget).current;
    target?.scrollIntoView({ block: "nearest", behavior: "instant" });
    target?.focus({ preventScroll: true });
    // Loading the messages moves the answer, so it is brought back into view once they are there.
  }, [generalFocus, thread.name, answer?.id, loaded]);
  return <section className="thread-pane" aria-label={threadName(thread, team)} {...colors}>
    <div className="thread-header">
      {thread.dm ? <LockKeyhole size={16} /> : <Hash size={17} />}
      <h2>{threadName(thread, team)}</h2>
      {thread.closed ? <span className="team-meta">Closed</span> : thread.planning && <span className="planning-chip">Planning</span>}
      {!thread.closed && <ThreadMenu team={team} thread={thread} />}
    </div>
    {thread.name === "general" && <section aria-label="Goal" className="thread-goal" tabIndex={-1} ref={goalTarget}>
      <div className="team-section-label"><Pin size={13} /> Goal</div>
      {team.goal.text ? <div className="selectable">{team.goal.text}</div> : <p className="team-meta">Waiting for a Goal draft.</p>}
    </section>}
    <div className="thread-history" ref={scroller}
      onScroll={e => { const el = e.currentTarget; follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80; }}>
      {dispute && <section className="dispute-context">
        <div className="team-section-label">Disputed finding</div>
        {finding && <><strong className="selectable">{finding.description}</strong><p className="decision-evidence selectable">{finding.evidence}</p></>}
        <div className="decision-meta"><span>{arbitration(team, dispute)}</span>
          <Button className="team-link" onClick={() => openDecision(dispute.id)}>View decision</Button></div>
      </section>}
      {error && <div className="team-inline-error" role="alert">{error} <Button onClick={() => retry.current()}>Retry</Button></div>}
      {!error && !messages?.length && <p className="team-blank">{messages ? "No messages yet." : "Loading messages…"}</p>}
      {historyError && <div className="team-inline-error" role="alert">{historyError.message} <Button onClick={() => void older.current(historyError.through)}>Retry earlier messages</Button></div>}
      {!historyError && (messages?.[0]?.number ?? 0) > 1 && <Button className="team-link" disabled={loadingOlder} onClick={() => { follow.current = false; void older.current(); }}>
        {loadingOlder ? "Loading earlier messages..." : "Show earlier messages"}</Button>}
      {messages?.map(m => {
        const sender = m.sender;
        const you = sender.kind === "user";
        const member = you ? undefined : team.members.find(a => a.sessionId === sender.id);
        const name = you ? "You" : member?.displayName ?? team.formerNames[sender.id] ?? "Former member";
        return m.kind === "notice" ? <div key={m.number} id={"post-" + m.number} tabIndex={-1} className="fabric-notice thread-notice">
          <Info size={13} /><span className="fabric-label selectable" title={m.text}>{m.text}</span><span>#{m.number}</span>
        </div> : <article id={"post-" + m.number} key={m.number} tabIndex={-1} className={"thread-post" + (you ? " from-you" : "")}>
          <PostRefs post={m} messages={byNumber} decisions={decisions} team={team} open={ref => openRef(m, ref)} />
          <div className="post-byline">{member && <MemberInitial name={member.displayName} />}
            <strong>{name}</strong>
            {dispute?.statements?.finding === m.number && <span className="decision-chip">For the finding</span>}
            {dispute?.statements?.challenge === m.number && <span className="decision-chip">Challenge</span>}
            <span className="post-number">#{m.number}</span>
            {writable && <IconButton icon={CornerUpLeft} size={12} className="post-reply" label={"Reply to #" + m.number}
              onClick={() => { reply("#" + m.number); composerRef.current?.focus(); }} />}
          </div>
          {you ? <div className="user-bubble selectable">{m.text}</div> : <Markdown text={m.text} />}
        </article>;
      })}
      {answer && <section aria-label="Final answer" className="thread-post" tabIndex={-1} ref={answerTarget}>
        <h3 className="team-section-label">Final answer</h3>
        <Markdown text={decisionText(team, answer)} />
      </section>}
      {dispute && dispute.state !== "open" && <div className="dispute-ruling">
        <div className="team-section-label">{dispute.decidedBy ? "Ruling" : "Outcome"}</div><strong>{dispute.state === "approved" ? "Finding upheld" :
          dispute.state === "rejected" ? "Finding dismissed" : "Dispute " + dispute.state}</strong>
        {dispute.decidedBy && <span className="team-meta">Decided by {ruledBy(team, dispute)}</span>}
        {dispute.reason && <p className="decision-evidence selectable">{dispute.reason}</p>}
      </div>}
    </div>
    {writable ? <TeamComposer input={composerRef} team={team} thread={thread} draft={draft} change={change} replyRef={replyRef} reply={reply} /> :
      <div className="thread-readonly"><LockKeyhole size={13} />{thread.dm ? "Only the two agents can post in this DM." : "This thread is closed."}</div>}
  </section>;
}
