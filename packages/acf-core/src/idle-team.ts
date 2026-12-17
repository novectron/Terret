import { roster } from "./participants.ts";
import { reviewCoverage } from "./review-coverage.ts";
import { addNotice, type Store } from "./store.ts";
import { refreshOffers } from "./tasks.ts";
import { cancelTimer, startTimer } from "./timers.ts";
import { clearCard, showCard, submissionById, type Task } from "./work-records.ts";

const interval = 5 * 60 * 1000;
export const idleOffer = "idle.offer";
export const idleCard = "idle.card";
const subject = "team";

export function teamIsIdle(store: Store): boolean {
  return !!store.db.prepare(`SELECT 1 FROM goal WHERE state = 'active' AND decision IS NOT NULL
    AND EXISTS (SELECT 1 FROM participants WHERE NOT removed)
    AND NOT EXISTS (SELECT 1 FROM participants m LEFT JOIN presence p ON p.agent = m.id
      WHERE NOT m.removed AND (coalesce(p.state, 'idle') <> 'idle' OR coalesce(p.background, 0) = 1))`).get();
}

export function refreshIdle(store: Store, progressed = false): void {
  if (progressed) {
    cancelTimer(store, idleOffer, subject);
    cancelTimer(store, idleCard, subject);
    clearCard(store, "idle_team", subject);
  }
  if (!teamIsIdle(store)) {
    cancelTimer(store, idleOffer, subject);
    return;
  }
  store.db.prepare(`INSERT OR IGNORE INTO timers (kind, subject, remaining_ms) SELECT ?, ?, ?
    WHERE NOT EXISTS (SELECT 1 FROM timers WHERE kind = ?)
    AND NOT EXISTS (SELECT 1 FROM work_cards WHERE kind = 'idle_team')`).run(idleOffer, subject, interval, idleCard);
}

type Obligation = { order: number; waitingOn: string; offer: () => void };

function oldestObligation(store: Store): Obligation | undefined {
  const obligations: Obligation[] = [];
  const inbox = store.db.prepare(`SELECT i.*, a.version AS position FROM actionable_inbox i
    JOIN activity a ON a.kind = 'inbox' AND a.subject = CAST(i.id AS TEXT)
    JOIN participants p ON p.id = i.agent AND NOT p.removed
    WHERE (i.kind = 'message' AND i.obligation IN ('open', 'no_reply'))
    OR (i.kind IN ('vote', 'decision.approval') AND i.obligation = 'open')
    ORDER BY a.version`).all() as { id: number; thread: string | null; number: number | null; decision: string | null; agent: string; kind: string; position: number }[];
  const grouped = new Map<string, typeof inbox>();
  for (const item of inbox) {
    const key = item.decision ? `${item.kind}/${item.decision}` : `${item.thread}/${item.number}`;
    const group = grouped.get(key);
    if (group) group.push(item);
    else grouped.set(key, [item]);
  }
  for (const same of grouped.values()) {
    const item = same[0]!;
    const waitingOn = item.decision ? `a ruling on decision ${item.decision}` : `a reply to #${item.thread} (${item.number})`;
    obligations.push({ order: item.position, waitingOn, offer() {
      for (const i of same) {
        store.db.prepare("UPDATE inbox SET obligation = 'open', pending = 'notice', release = 'ready', inferred_turn = NULL WHERE id = ?").run(i.id);
        store.checkDelivery(i.agent, "arrival");
      }
    } });
  }
  const tasks = store.db.prepare(`SELECT t.*, CASE t.state WHEN 'open' THEN a.created ELSE a.updated END AS position FROM tasks t JOIN (
    SELECT subject, min(version) AS created, max(version) AS updated FROM activity WHERE kind = 'task' GROUP BY subject
    ) a ON a.subject = t.id WHERE t.state IN ('open', 'in_review')`).all() as (Task & { position: number })[];
  for (const task of tasks) {
    if (task.state === "open") {
      obligations.push({ order: task.position, waitingOn: `someone to claim “${task.title}”`, offer() {
        const offers = store.db.prepare("SELECT id, agent FROM inbox WHERE task = ? AND kind = 'offer' AND obligation <> 'answered'")
          .all(task.id) as { id: number; agent: string }[];
        for (const item of offers) {
          store.db.prepare("UPDATE inbox SET obligation = 'open', pending = 'notice', release = 'ready', inferred_turn = NULL WHERE id = ?")
            .run(item.id);
          store.checkDelivery(item.agent, "arrival");
        }
        refreshOffers(store);
      } });
    } else {
      const submission = submissionById(store, task.submission!)!;
      const coverage = reviewCoverage(store, task, submission);
      const claims = store.db.prepare("SELECT id, reviewer FROM reviews WHERE task = ? AND state = 'claimed'").all(task.id);
      if (!coverage.audience.length && !coverage.missing && !claims.length) continue;
      obligations.push({ order: task.position, waitingOn: `a review of “${task.title}”`, offer() {
        for (const agent of coverage.audience) addNotice(store, agent, "review.available", `Still open: review “${task.title}” (task ${task.id}).`, null, null, task.id);
        for (const claim of claims) {
          if (typeof claim.reviewer === "string") addNotice(store, claim.reviewer, "review.claimed", `Still open: review ${claim.id} of “${task.title}”.`, null, null, task.id);
        }
      } });
    }
  }
  const unstarted = store.db.prepare(`SELECT i.id, i.agent, i.thread, i.number, i.kind, i.decision, i.summary, a.version AS position
    FROM actionable_inbox i JOIN activity a ON a.kind = 'inbox' AND a.subject = CAST(i.id AS TEXT)
    JOIN participants p ON p.id = i.agent AND NOT p.removed
    WHERE EXISTS (SELECT 1 FROM delivery_items r WHERE r.item = i.id AND r.mode <> 'steer' AND r.turn IS NULL)
    AND NOT EXISTS (SELECT 1 FROM delivery_items r WHERE r.item = i.id AND r.turn IS NOT NULL)
    AND (i.obligation = 'open' OR i.obligation IS NULL) AND i.kind NOT IN ('idle.delivery', 'idle.check')`).all() as
    { id: number; agent: string; thread: string | null; number: number | null; kind: string; decision: string | null; summary: string | null; position: number }[];
  for (const item of unstarted) {
    const name = roster(store).find(p => p.id === item.agent)!.displayName;
    const ref = item.number ? `#${item.thread} (${item.number})` : item.summary ?? (item.thread ? `#${item.thread}` : item.kind);
    obligations.push({ order: item.position, waitingOn: `${name} to start the delivery for ${ref}`, offer() {
      store.db.prepare("UPDATE inbox SET pending = 'item', release = 'ready' WHERE id = ?").run(item.id);
      addNotice(store, item.agent, "idle.delivery", `Still open: the earlier delivery for ${ref}.`, item.decision);
    } });
  }
  return obligations.sort((a, b) => a.order - b.order)[0];
}

function waitingOnWork(store: Store): string {
  const ruling = store.db.prepare(`SELECT id, kind FROM decisions WHERE state = 'open' AND (kind <> 'finish' OR finish_ready)
    ORDER BY rowid LIMIT 1`).get();
  if (ruling) return ruling.kind === "finish" ? "your approval of the Final answer" : `your ruling on decision ${ruling.id}`;
  const task = store.db.prepare("SELECT title FROM tasks WHERE state = 'in_progress' ORDER BY rowid LIMIT 1").get();
  return task ? `the result for “${task.title}”` : "someone to say what is left for the Goal";
}

/** What an idle team needs to decide its next step: the tasks' states and any open decision. */
export function goalStanding(store: Store): string {
  const tasks = store.db.prepare("SELECT title, state FROM tasks WHERE state <> 'dismissed' ORDER BY rowid").all() as { title: string; state: Task["state"] }[];
  const complete = tasks.filter(t => t.state === "complete").length;
  const unfinished = tasks.filter(t => t.state !== "complete").map(t => `“${t.title}” (${t.state.replace("_", " ")})`);
  const decisions = store.db.prepare("SELECT id, kind FROM decisions WHERE state = 'open' ORDER BY rowid").all() as { id: string; kind: string }[];
  return [
    "The Goal is still open.",
    !tasks.length ? "There are no tasks." : `${complete} of ${tasks.length} ${tasks.length === 1 ? "task is" : "tasks are"} complete.`,
    ...(unfinished.length ? [`Not complete: ${unfinished.join(", ")}.`] : []),
    decisions.length ? `Open decisions: ${decisions.map(d => `${d.kind} ${d.id}`).join(", ")}.` : "No decision is open.",
  ].join(" ");
}

export const idleTimers = {
  [idleOffer](store: Store) {
    const obligation = oldestObligation(store);
    if (obligation) obligation.offer();
    else {
      const standing = goalStanding(store);
      for (const agent of roster(store)) addNotice(store, agent.id, "idle.check", standing);
    }
    startTimer(store, idleCard, subject, interval);
  },
  [idleCard](store: Store) {
    const waitingOn = oldestObligation(store)?.waitingOn ?? waitingOnWork(store);
    showCard(store, subject, { kind: "idle_team", waitingOn });
  },
};
