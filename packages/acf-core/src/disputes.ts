import { findParticipant } from "./participants.ts";
import type { Store } from "./store.ts";
import { numberedThread } from "./threads.ts";
import { refuse, type Actor, type Result } from "./types.ts";
import { implementors, type Finding } from "./work-records.ts";

type Dispute = { decision: string; thread: string; arbitrator: string | null; task: string };

export function getDispute(store: Store, decision: string): Dispute | undefined {
  return store.db.prepare(`SELECT d.decision, d.thread, d.arbitrator, f.task
    FROM disputes d JOIN findings f ON f.id = d.finding WHERE d.decision = ?`).get(decision) as Dispute | undefined;
}

/** Identify the two statements by message number, including when a co-raiser spoke for the challenge. */
export function disputeStatements(store: Store, decision: string): Record<string, number> {
  const rows = store.db.prepare(`SELECT p.side, MIN(m.number) AS number FROM dispute_parties p
    JOIN disputes d ON d.decision = p.decision JOIN messages m ON m.thread = d.thread AND m.sender_id IS p.agent
    WHERE p.decision = ? AND m.kind = 'message' GROUP BY p.side`).all(decision);
  return Object.fromEntries(rows.map(r => [r.side, r.number as number]));
}

/** The finding author speaks for the finding. The raiser and the task's implementors share the challenge. */
export function openDispute(store: Store, decision: string, raiser: string | null, finding: Finding): void {
  const parties = new Set([raiser, ...implementors(store, finding.task), finding.author]);
  const members = [...parties].filter((id): id is string => id !== null && !findParticipant(store, id)!.removed);
  const number = Number(store.db.prepare("SELECT rowid FROM decisions WHERE id = ?").get(decision)!.rowid);
  const thread = numberedThread(store, "decision", number, members);
  store.db.prepare("INSERT INTO disputes (decision, finding, thread) VALUES (?, ?, ?)").run(decision, finding.id, thread);
  const add = store.db.prepare("INSERT INTO dispute_parties (decision, agent, side) VALUES (?, ?, ?)");
  for (const id of parties) add.run(decision, id, id === finding.author ? "finding" : "challenge");
}

/** Co-raisers of one open finding share its hearing and statement. Identity comes from each raise. */
export function joinOpenDispute(store: Store, finding: string, raiser: string | null): Result<string> | undefined {
  const hearing = store.db.prepare(`SELECT a.decision, a.thread, a.arbitrator FROM disputes a JOIN decisions d ON a.decision = d.id
    WHERE a.finding = ? AND d.state = 'open'`).get(finding) as Pick<Dispute, "decision" | "thread" | "arbitrator"> | undefined;
  if (!hearing) return;
  if (raiser !== null && hearing.arbitrator === raiser) return refuse("already_claimed", "You arbitrate this dispute. Rule with vote or escalate it.");
  if (!store.db.prepare("SELECT 1 FROM dispute_parties WHERE decision = ? AND agent IS ?").get(hearing.decision, raiser)) {
    store.db.prepare("INSERT INTO dispute_parties (decision, agent, side) VALUES (?, ?, 'challenge')").run(hearing.decision, raiser);
    if (raiser !== null) {
      store.db.prepare("INSERT OR IGNORE INTO thread_members (thread, participant_id) VALUES (?, ?)").run(hearing.thread, raiser);
      store.checkDelivery(raiser);
    }
  }
  return { ok: true, value: hearing.decision };
}

export function claimDispute(store: Store, actor: Actor, id: string): Result {
  if (actor.kind !== "agent") return refuse("forbidden", "Only an invited agent can claim arbitration.");
  const dispute = getDispute(store, id);
  if (!dispute) return refuse("not_found", "Supply the decision id of a dispute over a finding.");
  if (dispute.arbitrator && dispute.arbitrator !== actor.id) return refuse("occupied", "This dispute already has an arbitrator.");
  if (!store.db.prepare("SELECT 1 FROM decision_approvers WHERE decision = ? AND agent = ?").get(id, actor.id)) {
    return refuse("not_eligible", "Only a currently invited independent agent can claim this dispute.");
  }
  if (!dispute.arbitrator) {
    store.db.prepare("UPDATE disputes SET arbitrator = ? WHERE decision = ?").run(actor.id, id);
    store.db.prepare(`UPDATE inbox SET summary = ? WHERE kind = 'decision.approval' AND decision = ? AND agent = ? AND obligation = 'open'`)
      .run(`You are arbitrating ${id}. Read #${dispute.thread} and vote yes to uphold or no to dismiss the finding.`, id, actor.id);
    store.db.prepare("INSERT OR IGNORE INTO thread_members (thread, participant_id) VALUES (?, ?)").run(dispute.thread, actor.id);
    store.workChanged = store.progressed = true;
    store.checkDelivery(actor.id);
  }
  return { ok: true, value: { kind: "dispute", id, thread: dispute.thread, arbitrator: actor.id } };
}

/** Count immutable posts by side, so retries, transfers and thread membership edits cannot buy another round. */
export function checkDisputePost(store: Store, thread: string, sender: Exclude<Actor, { kind: "host" }>) {
  const dispute = store.db.prepare(`SELECT d.decision FROM disputes d JOIN decisions r ON r.id = d.decision
    WHERE d.thread = ? AND r.state = 'open'`).get(thread) as { decision: string } | undefined;
  if (!dispute) return;
  const party = store.db.prepare("SELECT side FROM dispute_parties WHERE decision = ? AND agent IS ?")
    .get(dispute.decision, sender.kind === "user" ? null : sender.id) as { side: string } | undefined;
  if (!party) {
    if (sender.kind === "agent") return refuse("forbidden", "Only the two sides may post before the ruling. The arbitrator rules with vote.");
    return;
  }
  if (store.db.prepare(`SELECT 1 FROM messages m JOIN dispute_parties p ON m.sender_id IS p.agent
    WHERE m.thread = ? AND m.kind = 'message' AND p.decision = ? AND p.side = ? LIMIT 1`).get(thread, dispute.decision, party.side)) {
    return refuse("side_already_posted", "Your side has posted its statement. Wait for the ruling or escalate to the user.");
  }
}
