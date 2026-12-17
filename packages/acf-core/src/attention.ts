import { workStatus } from "./work.ts";
import { currentGoal, waitingDecisions } from "./decision-records.ts";
import { roster } from "./participants.ts";
import { getPresence } from "./presence.ts";
import type { Store } from "./store.ts";
import { resolveThread } from "./threads.ts";
import { refuse, query, type Operation, type TeamMode } from "./types.ts";

type Setting = { thread: string; follow: number; preference: "wake" | "steer" | "wait" | null };
function settings(store: Store, agent: string) {
  const rows = store.db.prepare(`
    SELECT s.thread, s.follow, s.preference FROM attention s JOIN thread_audience a ON a.thread = s.thread AND a.agent = s.agent
    WHERE s.agent = ? ORDER BY s.thread
  `).all(agent) as Setting[];
  return rows.map(row => ({ ...row, follow: !!row.follow }));
}

type Reference = { thread: string | null; number: number | null; decision: string | null; task: string | null; kind: string };
function reference(row: Reference): string {
  if (row.number !== null) return `#${row.thread} ${row.number}`;
  if (row.task) return `${row.kind} ${row.task}`;
  return row.decision ? `${row.kind.split(".")[0]} ${row.decision}` : row.kind;
}

/** Team-wide state is readable even after the last member leaves. */
function teamStatus(store: Store) {
  const { mode } = store.db.prepare("SELECT mode FROM team_identity WHERE singleton = 1").get() as { mode: TeamMode };
  return { teamMode: mode, goal: currentGoal(store) };
}

export const attentionOps: Record<string, Operation> = {
  "team.status": query(store => ({ ok: true, value: teamStatus(store) })),

  my_status: query((store, actor) => {
    if (actor.kind !== "agent") return refuse("forbidden", "Only an agent has a personal inbox.");
    const members = roster(store).map(member => ({ ...member, presence: getPresence(store, member.id) }));
    const self = members.find(member => member.id === actor.id)!;
    const unread = (store.db.prepare(`
      SELECT thread, number, decision, task, kind FROM actionable_inbox WHERE agent = ? AND seen = 0 AND pending IS NOT NULL ORDER BY id
    `).all(actor.id) as Reference[]).map(reference);
    const obligations = (store.db.prepare(`
      SELECT kind, thread, number, decision, task, obligation AS state FROM actionable_inbox
      WHERE agent = ? AND obligation IS NOT NULL ORDER BY id
    `).all(actor.id) as (Reference & { state: string })[]).map(row => ({ ref: reference(row),
      state: row.kind === "offer" && row.state === "no_reply" ? "declined" : row.state }));
    const votes = store.db.prepare(`
      SELECT b.decision, b.answer, v.state FROM vote_voters b JOIN votes v ON v.decision = b.decision
      WHERE b.agent = ? ORDER BY b.rowid
    `).all(actor.id) as { decision: string; answer: string | null; state: string }[];
    const planning = store.db.prepare(`SELECT a.thread FROM thread_audience a JOIN threads t ON t.name = a.thread
      WHERE a.agent = ? AND t.planning ORDER BY a.thread`).all(actor.id) as { thread: string }[];
    return { ok: true, value: { roster: members, role: self.role, permissions: self.permissions, unreadCount: unread.length,
      unread, attention: settings(store, actor.id), ...teamStatus(store), planningThreads: planning.map(row => row.thread), obligations, votes,
      decisions: waitingDecisions(store, actor.id), ...workStatus(store, actor.id) } };
  }),

  set_attention(store, actor, { thread, follow, preference }) {
    if (actor.kind !== "agent") return refuse("forbidden", "Only an agent can set its own attention.");
    if ((follow === undefined && preference === undefined) || (follow !== undefined && typeof follow !== "boolean") ||
        (preference !== undefined && preference !== null && preference !== "wake" && preference !== "steer" && preference !== "wait")) {
      return refuse("invalid_args", "Supply follow as a boolean or preference as wake, steer, wait or null to reset it.");
    }
    const target = resolveThread(store, actor, thread);
    if (!target.ok) return target;
    if (!target.value.members.includes(actor.id)) return refuse("forbidden", "Set attention on a thread you belong to.");
    const name = target.value.name;
    const current = store.db.prepare("SELECT follow, preference FROM attention WHERE agent = ? AND thread = ?")
      .get(actor.id, name) as Setting | undefined;
    const value = { thread: name, follow: follow ?? !!current?.follow, preference: preference === undefined ? current?.preference ?? null : preference };
    store.db.prepare(`
      INSERT INTO attention (agent, thread, follow, preference) VALUES (?, ?, ?, ?)
      ON CONFLICT (agent, thread) DO UPDATE SET follow = excluded.follow, preference = excluded.preference
      WHERE follow <> excluded.follow OR preference IS NOT excluded.preference
    `).run(actor.id, name, Number(value.follow), value.preference);
    store.checkDelivery(actor.id);
    return { ok: true, value };
  },
};
