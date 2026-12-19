import { useAction } from "../ui/use-action.ts";
import type { NeedsYouItem, TeamDecision, TeamDetail } from "@terret/protocol";
import { CheckCircle2, ChevronRight, MessageSquare } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useState } from "react";
import { useConnection } from "../state/connection.ts";
import { ScreenRow, ScreenSection } from "../shell/Screen.tsx";
import { harnessName } from "../shell/SessionBits.tsx";
import { Button } from "../ui/primitives.tsx";
import { DecisionCard } from "./DecisionCard.tsx";
import { decisionText, decisionTitle, memberName, type reviewItems } from "./review.ts";
import { TurnActivity, type TurnRef } from "./TurnActivity.tsx";
import { disputedFinding, planReview, ruledBy } from "./decision-view.ts";
import { PlanningCard } from "./PlanningChanges.tsx";
import { RequestItem } from "./RequestItem.tsx";
import { BrowserApproval } from "../panels/BrowserApproval.tsx";
import { PresenceDot, threadName } from "./TeamBits.tsx";
import { WorkCard } from "./WorkCard.tsx";
import { MergeList } from "./MergeAction.tsx";

export function ActionCenter({ team, review, openThread, openGeneral, openTurn, openTask, openSubmission, openDecision, openChanges, openAgent, selectedAgent, focus }: {
  team: TeamDetail; review: ReturnType<typeof reviewItems>; openThread(name: string): void;
  openAgent(id: string): void; selectedAgent?: string;
  openTask(id: string): void; openSubmission(id: string): void;
  openDecision(id: string): void; openChanges(id: string): void; focus?: string | null;
  openGeneral(target: "goal" | "answer"): void; openTurn(turn: TurnRef): void;
}) {
  const [all, setAll] = useState(false);
  // Always mounted, so answering an item that then disappears is still announced and seen.
  const [announcement, setAnnouncement] = useState("");
  // Clear, then set on the next frame: the same words twice are still a new announcement, in a region that stays mounted.
  const announce = useCallback((text: string) => {
    setAnnouncement("");
    requestAnimationFrame(() => setAnnouncement(text));
  }, []);
  useEffect(() => {
    if (!announcement) return;
    const t = setTimeout(() => setAnnouncement(""), 4000);
    return () => clearTimeout(t);
  }, [announcement]);
  const unread = team.threads.filter(t => t.unreadCount > 0);
  const pinnedAnswer = team.goal.state === "done" && review.recent.find(d => d.kind === "finish" && d.state === "approved");
  const pinnedGoal = review.recent.find(d => d.id === team.goal.decisionId);
  const deciding = review.open.filter(d => !review.needs.some(n => n.kind === "decision" && n.decision.id === d.id));
  const recent = all || review.recent.findIndex(d => d.id === focus) >= 5 ? review.recent : review.recent.slice(0, 5);
  return <div className="screen action-center"><div className="screen-content">
      <section className="action-needs" aria-label="Needs you"><h2>Needs you{review.count > 0 && <span className="team-count">{review.count}</span>}</h2>
        <p className="action-announce" role="status" aria-live="polite">{announcement}</p>
        {review.needs.length === 0 && <p className="action-empty"><CheckCircle2 size={16} /> You're all caught up.</p>}
        {review.needs.map(item => {
          if (item.kind === "browser") return <BrowserApproval key={item.prompt.requestId} surface="team"
            sessionId={item.member.sessionId} name={item.member.displayName} prompt={item.prompt} />;
          if (item.kind === "folder") return <FolderAlert key={item.card.id} card={item.card} team={team} open={() => openTask(item.taskId)} />;
          if (item.kind === "limit") return <LimitCard key={item.card.id} card={item.card} sessionId={item.sessionId} />;
          if (item.kind === "planning") return <PlanningCard key={item.card.id} team={team} flag={item.card} open={() => openChanges(item.card.id)} />;
          if (item.kind === "work") return <WorkCard key={item.card.id} team={team} work={item.work} openTask={openTask} openSubmission={openSubmission} />;
          if (item.kind === "request") return <RequestItem key={item.member.sessionId + "/" + item.request.id} member={item.member} request={item.request} announce={announce} />;
          const plan = planReview(item.decision, team.tasks);
          if (plan) return <article className="work-card" key={item.card.id}>
            <strong>Plan from {item.decision.raiser.kind === "user" ? "you" : memberName(team, item.decision.raiser.id)}</strong>
            <p>{plan.tasks.length === 1 ? "1 proposed task" : plan.tasks.length + " proposed tasks"}</p>
            <div className="work-actions"><Button variant="gray" onClick={() => openDecision(item.decision.id)}>Review plan</Button></div>
          </article>;
          return <DecisionCard key={item.card.id} team={team} decision={item.decision} focused={focus === item.decision.id} openThread={openThread} openTask={openTask} />;
        })}
      </section>
      {!!team.members.length && <ScreenSection title="Agents"><ul className="screen-list">
        {team.members.map(m => <ScreenRow key={m.sessionId} harness={m.harness} title={m.displayName} selected={m.sessionId === selectedAgent}
          detail={[m.role, m.activity].filter(Boolean).join(" · ") || harnessName(m.harness)} accessory={<PresenceDot presence={m.presence} label />}
          onSelect={() => openAgent(m.sessionId)} />)}
      </ul></ScreenSection>}
      <section className="screen-section" aria-label="Activity"><h2>Activity</h2>
        {unread.map(t => <button type="button" key={t.name} className="activity-row" onClick={() => openThread(t.name)}>
          <MessageSquare size={14} /><span className="activity-text">{threadName(t, team)}</span>
          <span className="activity-meta">{t.unreadCount} unread</span></button>)}
        {deciding.map(d => <DecisionActivity key={d.id} team={team} decision={d} focused={focus === d.id}
          openDecision={openDecision} openTask={openTask} openThread={openThread} />)}
        {recent.map(d => <DecisionActivity general={d === pinnedAnswer ? () => openGeneral("answer") : d === pinnedGoal ? () => openGeneral("goal") : undefined}
          key={d.id} team={team} decision={d} focused={focus === d.id} openDecision={openDecision} openTask={openTask} openThread={openThread} />)}
        {recent.length < review.recent.length && <Button className="activity-more" onClick={() => setAll(true)}>Show {review.recent.length - recent.length} more</Button>}
        <TurnActivity team={team} open={openTurn} />
      </section>
  </div></div>;
}

function FolderAlert({ card, team, open }: { card: NeedsYouItem; team: TeamDetail; open(): void }) {
  const client = useConnection(s => s.client)!;
  const act = useAction();
  const mainCopy = card.kind === "main_copy";
  return <article className="work-card"><strong>{mainCopy ? "Main copy changed" : card.summary}</strong>
    <button className="work-task-link" onClick={open}>{team.tasks.find(t => t.id === card.taskId)?.title ?? "View task"}</button>
    {mainCopy ? <>
      <p>These project files changed during {card.sessionId ? memberName(team, card.sessionId) + "’s" : "the task’s"} turn.</p>
      <ul className="flag-files selectable">{card.paths?.map(path => <li key={path}>{path}</li>)}</ul>
      <Button disabled={act.pending} onClick={() => void act.act(() => client.request("needsYou.resolve", { id: card.id, action: "dismiss" }))}>Dismiss</Button>
    </> : card.prerequisites && <MergeList teamId={card.teamId} tasks={card.prerequisites} />}
    {act.error && <p className="sheet-error" role="alert">{act.error}</p>}
  </article>;
}

function LimitCard({ card, sessionId }: { card: NeedsYouItem; sessionId: string }) {
  const client = useConnection(s => s.client)!;
  const act = useAction();
  return <article className="work-card"><strong>{card.summary}</strong><div className="work-actions">
    <Button variant="gray" disabled={act.pending} onClick={() => void act.act(() =>
      client.request("session.resumeAfterLimit", { sessionId, resetAt: card.createdAt }))}>Resume</Button>
    <Button disabled={act.pending} onClick={() => void act.act(() => client.request("needsYou.resolve", { id: card.id, action: "dismiss" }))}>Dismiss</Button>
  </div>{act.error && <p role="alert" className="sheet-error">{act.error}</p>}</article>;
}

/** One line per decision; its details open in place rather than on another screen. */
function DecisionActivity({ team, decision: d, focused, openDecision, openTask, openThread, general }: {
  team: TeamDetail; decision: TeamDecision; focused: boolean; openDecision(id: string): void; general?(): void;
  openTask(id: string): void; openThread(name: string): void;
}) {
  const [open, setOpen] = useState(focused);
  useLayoutEffect(() => { if (focused) setOpen(true); }, [focused]);
  const pending = d.state === "open";
  const plan = planReview(d, team.tasks);
  const text = general ? (d.kind === "finish" ? "Final answer" : "Goal") : plan ? plan.text ?? plan.tasks.length + " proposed tasks" : disputedFinding(team, d)?.description ?? decisionText(team, d);
  const by = ruledBy(team, d);
  const state = pending ? d.vote?.state === "open" ? "Voting" : "Open" : d.state[0]!.toUpperCase() + d.state.slice(1) + (by ? " by " + (by === "You" ? "you" : by) : "");
  return <div className="activity-item" data-open={open || undefined}>
    <button type="button" className="activity-row" aria-expanded={open} onClick={() => setOpen(!open)}>
      <ChevronRight size={13} className="chevron" />
      <span className="activity-text"><span className="activity-subject">{text}</span><small>{general ? "General" : !pending && d.kind === "goal" ? "Goal" : decisionTitle(d)}</small></span>
      <span className="activity-meta" data-state={d.state}>{state}</span></button>
    {open && <div className="activity-detail">
      {general && <Button className="team-link" onClick={general}>View in General</Button>}
      {plan && pending ? <Button className="team-link" onClick={() => openDecision(d.id)}>Review the plan</Button> : <DecisionCard team={team} decision={d} focused={focused} openTask={openTask} openThread={openThread} />}
    </div>}
  </div>;
}
