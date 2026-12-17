import { getPresence } from "./presence.ts";
import { addNotice, type Store } from "./store.ts";
import { cancelTimer, startTimer } from "./timers.ts";
import { refuse, type Result } from "./types.ts";
import type { VoteAnswer } from "@terret/acf-agent";

type Outcome = "passed" | "failed";
type VoteState = "open" | Outcome | "canceled";
type Voter = { agent: string; answer: VoteAnswer | null; reason: string | null };
type Ballot = { decision: string; agent: string; answer: VoteAnswer; reason: string | null };

const deadline = "vote.deadline";
export const voteDurationMs = 30 * 60 * 1000;

function voters(store: Store, decision: string): Voter[] {
  return store.db.prepare("SELECT agent, answer, reason FROM vote_voters WHERE decision = ? ORDER BY rowid")
    .all(decision) as Voter[];
}

export function voteState(store: Store, decision: string): VoteState | undefined {
  return store.db.prepare("SELECT state FROM votes WHERE decision = ?").get(decision)?.state as VoteState | undefined;
}

/** Unanswered ballots count in the closing tally without attributing a vote to the agent. */
function tally(electorate: Voter[], closed: boolean) {
  const counts = { yes: 0, no: 0, abstain: 0 };
  for (const voter of electorate) {
    if (voter.answer !== null) counts[voter.answer]++;
    else if (closed) counts.abstain++;
  }
  return counts;
}

export function readVote(store: Store, decision: string) {
  const state = voteState(store, decision);
  if (!state) return null;
  const members = voters(store, decision);
  return {
    state, electorate: members.map(voter => voter.agent), answers: members.filter(voter => voter.answer !== null),
    tally: tally(members, state === "passed" || state === "failed"),
  };
}

export function openVote(store: Store, decision: string, electorate: string[]): void {
  store.db.prepare("INSERT INTO votes (decision, state) VALUES (?, 'open')").run(decision);
  const add = store.db.prepare("INSERT INTO vote_voters (decision, agent) VALUES (?, ?)");
  for (const agent of electorate) add.run(decision, agent);
  startTimer(store, deadline, decision, voteDurationMs);
  store.changed = true;
  for (const agent of electorate) addNotice(store, agent, "vote", `Vote requested on ${decision}.`, decision);
}

/** A No may still become a Yes until everyone has answered, gone offline, or run out of active time. */
export function closeVoteIfReady(store: Store, decision: string, atDeadline: boolean): Outcome | undefined {
  if (voteState(store, decision) !== "open") return;
  const members = voters(store, decision);
  const unanswered = members.filter(voter => voter.answer === null);
  if (!atDeadline && unanswered.some(voter => getPresence(store, voter.agent) !== "offline")) {
    return;
  }
  const counts = tally(members, true);
  const state = counts.yes > 0 && counts.no === 0 ? "passed" : "failed";
  store.db.prepare("UPDATE votes SET state = ? WHERE decision = ?").run(state, decision);
  cancelTimer(store, deadline, decision);
  store.changed = true;
  for (const { agent } of members) {
    addNotice(store, agent, "vote.closed", `Vote on ${decision} ${state} (${counts.yes} yes, ${counts.no} no, ${counts.abstain} abstain).`, decision);
  }
  return state;
}

export function cancelVote(store: Store, decision: string): void {
  const { changes } = store.db.prepare("UPDATE votes SET state = 'canceled' WHERE decision = ? AND state = 'open'")
    .run(decision);
  if (changes) {
    cancelTimer(store, deadline, decision);
    store.changed = true;
    for (const { agent } of voters(store, decision)) addNotice(store, agent, "vote.canceled", `Vote on ${decision} canceled.`, decision);
  }
}

export function parseBallot(agent: string, args: Record<string, unknown>): Result<Ballot> {
  const { decision, answer, reason } = args;
  if (typeof decision !== "string" || !decision || (answer !== "yes" && answer !== "no" && answer !== "abstain") ||
      (reason !== undefined && typeof reason !== "string")) {
    return refuse("invalid_args", "Supply a decision id, yes, no or abstain, and an optional reason.");
  }
  return { ok: true, value: { decision, agent, answer, reason: reason ?? null } };
}

export function castVote(store: Store, ballot: Ballot): Result<Ballot> {
  const { decision, agent, answer } = ballot;
  const state = voteState(store, decision);
  if (!state) return refuse("not_found", "There is no vote for that decision.");
  const voter = store.db.prepare("SELECT answer, reason FROM vote_voters WHERE decision = ? AND agent = ?")
    .get(decision, agent);
  if (!voter) return refuse("not_eligible", "This agent was outside the electorate when the vote opened.");

  if (voter.answer !== answer || voter.reason !== ballot.reason) {
    if (state !== "open") return refuse("vote_closed", "Voting has closed for this decision.");
    store.db.prepare("UPDATE vote_voters SET answer = ?, reason = ? WHERE decision = ? AND agent = ?")
      .run(answer, ballot.reason, decision, agent);
    store.db.prepare("UPDATE inbox SET obligation = 'answered', pending = NULL WHERE kind = 'vote' AND decision = ? AND agent = ?")
      .run(decision, agent);
    store.changed = store.progressed = true;
    const name = store.db.prepare("SELECT display_name FROM participants WHERE id = ?").get(agent)!.display_name;
    for (const voter of voters(store, decision)) {
      if (voter.agent !== agent) addNotice(store, voter.agent, "vote.answered", `${name} voted ${answer} on ${decision}.`, decision, agent);
    }
  }
  return { ok: true, value: ballot };
}
