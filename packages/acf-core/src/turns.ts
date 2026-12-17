import { acknowledge, acknowledgeStart } from "./acknowledgments.ts";
import { findParticipant } from "./participants.ts";
import { getPresence } from "./presence.ts";
import { addNotice, type Store } from "./store.ts";
import { declineOffer, refreshOffers } from "./tasks.ts";
import { refuse, type Actor, type JsonValue, type Operation, type TurnKind, type TurnRecord } from "./types.ts";

type Turn = { id: number; turn_id: string; dispatch_id: string | null; kind: TurnKind; outcome: string | null; discarded: number };
type Receipt = {
  id: string; item: number; form: "item" | "notice"; kind: string;
  obligation: "open" | "answered" | "no_reply" | null; reminded: number; failures: number;
};
const isId = (id: unknown): id is string => typeof id === "string" && id.length > 0;
const isIds = (ids: unknown): ids is string[] => Array.isArray(ids) && [...ids].every(isId);
const isKind = (kind: unknown): kind is TurnKind => kind === "fabric" || kind === "mixed" || kind === "private" || kind === "other";

function checkHost(store: Store, actor: Actor, agent: unknown) {
  if (actor.kind !== "host") return refuse("forbidden", "Only the host can report turn events.");
  if (!isId(agent)) return refuse("invalid_args", "Supply an agent id.");
  if (findParticipant(store, agent)?.removed !== 0) return refuse("not_found", "No active participant has that id.");
}

export function activeTurn(store: Store, agent: string): Turn | undefined {
  return store.db.prepare("SELECT * FROM turns WHERE agent = ? AND outcome IS NULL AND discarded = 0").get(agent) as Turn | undefined;
}

export function turnRecord(store: Store, agent: string, turnId?: string): TurnRecord | undefined {
  const columns = "turn_id AS turnId, dispatch_id AS dispatchId, coalesce(observed_kind, kind) AS kind, goal_id AS goalId, outcome";
  return (turnId === undefined
    ? store.db.prepare(`SELECT ${columns} FROM turns WHERE agent = ? AND outcome IS NULL AND discarded = 0`).get(agent)
    : store.db.prepare(`SELECT ${columns} FROM turns WHERE agent = ? AND turn_id = ? AND discarded = 0`).get(agent, turnId)) as TurnRecord | undefined;
}

/** Record effective calls before caching their results. A replay or a read has no second effect to report. */
export function recordAction(store: Store, turn: number, op: string, value: JsonValue): void {
  const fields = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  let reference = fields.thread ?? fields.name ?? fields.decision ?? fields.id ?? "";
  const postedThread = op === "messages.send" ? fields.thread as string : null;
  if (postedThread !== null) reference = `#${postedThread} (#${fields.number})`;
  if (op === "vote") reference = `${fields.answer} on ${fields.decision}`;
  store.db.prepare("INSERT INTO turn_actions (turn, summary, posted_thread) VALUES (?, ?, ?)")
    .run(turn, `${op} ${reference}`.trimEnd(), postedThread);
}

function setBusy(store: Store, agent: string, working: boolean): void {
  // Turn boundaries report activity too. They cannot lift a host-imposed Hold or Block.
  if (getPresence(store, agent) === (working ? "idle" : "working")) {
    store.presenceChanged = true;
    store.db.prepare(`INSERT INTO presence (agent, state) VALUES (?, ?)
      ON CONFLICT (agent) DO UPDATE SET state = excluded.state`).run(agent, working ? "working" : "idle");
  }
  store.checkDelivery(agent);
}

function stillOpen(store: Store, item: number): void {
  store.db.prepare("UPDATE inbox SET pending = 'notice', release = 'ready' WHERE id = ? AND obligation = 'open'").run(item);
}

function bindDelivery(store: Store, agent: string, turn: number, dispatchId: string, items?: string[]): void {
  const receiptIds = items === undefined ? null : JSON.stringify(items);
  store.db.prepare(`UPDATE delivery_items SET turn = ?, mode = CASE mode WHEN 'steer' THEN 'queue' ELSE mode END
    WHERE dispatch_id = ? AND started = 0 AND (mode <> 'steer' OR ? IS NOT NULL)
    AND item IN (SELECT id FROM inbox WHERE agent = ?)
    AND (? IS NULL OR id IN (SELECT value FROM json_each(?)))`).run(turn, dispatchId, receiptIds, agent, receiptIds, receiptIds);
  acknowledgeStart(store, agent, turn);
}

function retry(store: Store, agent: string, receipt: Receipt, failed: boolean): void {
  store.db.prepare("UPDATE inbox SET pending = ?, release = ?, failures = failures + ? WHERE id = ?")
    .run(receipt.form, failed ? "backoff" : "private", Number(failed), receipt.item);
  if (failed) {
    const delay = Math.min(60_000, 5_000 * 2 ** Math.min(receipt.failures, 4));
    store.db.prepare(`INSERT INTO timers (kind, subject, remaining_ms) VALUES ('attention.retry', ?, ?)
      ON CONFLICT (kind, subject) DO UPDATE SET remaining_ms = max(remaining_ms, excluded.remaining_ms)`).run(agent, delay);
  }
}

function infer(store: Store, turn: number, receipt: Receipt): void {
  if (receipt.obligation !== "open") return;
  if (receipt.kind === "message") {
    // Posting in this thread already answered its open questions, in the posting transaction.
    store.db.prepare("UPDATE inbox SET obligation = 'no_reply', inferred_turn = ?, pending = NULL WHERE id = ?").run(turn, receipt.item);
  } else if (receipt.kind === "vote" && !receipt.reminded) {
    store.db.prepare("UPDATE inbox SET reminded = 1, pending = 'notice' WHERE id = ?").run(receipt.item);
  } else if (receipt.kind === "offer") {
    declineOffer(store, receipt.item, turn);
  }
}

export const turnOps: Record<string, Operation> = {
  "host.deliverySteered"(store, actor, { agent, turnId, dispatchId }) {
    const error = checkHost(store, actor, agent);
    if (error) return error;
    if (!isId(agent) || !isId(turnId) || !isId(dispatchId)) return refuse("invalid_args", "Supply the steer dispatch and turn.");
    const turn = store.db.prepare("SELECT id FROM turns WHERE agent = ? AND turn_id = ? AND NOT discarded").get(agent, turnId);
    if (!turn) return { ok: true, value: false };
    const rows = store.db.prepare(`UPDATE delivery_items SET turn = ? WHERE dispatch_id = ? AND mode = 'steer' AND turn IS NULL
      AND item IN (SELECT id FROM inbox WHERE agent = ?) RETURNING item, versions`).all(Number(turn.id), dispatchId, agent);
    acknowledge(store, agent, rows.flatMap(row => JSON.parse(row.versions as string)));
    for (const row of rows) stillOpen(store, Number(row.item));
    if (rows.length) store.checkDelivery(agent);
    return { ok: true, value: true };
  },

  "host.turnStarted"(store, actor, { agent, turnId, dispatchId = null, kind, goalId = null, items }) {
    const error = checkHost(store, actor, agent);
    if (error) return error;
    if (!isId(agent) || !isId(turnId) || !isKind(kind) || (dispatchId !== null && !isId(dispatchId)) || (items !== undefined && !isIds(items))) {
      return refuse("invalid_args", "Supply a turnId, a turn kind, and a dispatchId or null.");
    }
    const value = { agent, turnId };
    if (store.db.prepare("SELECT 1 FROM turns WHERE agent = ? AND turn_id = ?").get(agent, turnId)) return { ok: true, value };
    if (activeTurn(store, agent)) return refuse("turn_active", "End the current turn before reporting another.");
    const { lastInsertRowid } = store.db.prepare("INSERT INTO turns (agent, turn_id, dispatch_id, kind, goal_id) VALUES (?, ?, ?, ?, ?)")
      .run(agent, turnId, dispatchId, kind, goalId as string | null);
    if (dispatchId !== null) bindDelivery(store, agent, Number(lastInsertRowid), dispatchId, items);
    setBusy(store, agent, true);
    return { ok: true, value };
  },

  "host.turnKind"(store, actor, { agent, turnId, kind, dispatchId, goalId, items }) {
    const error = checkHost(store, actor, agent);
    if (error) return error;
    if (!isId(agent) || !isId(turnId) || !isKind(kind) || (items !== undefined && !isIds(items))) return refuse("invalid_args", "Supply a turnId and a turn kind.");
    store.db.prepare(`UPDATE turns SET observed_kind = ?, dispatch_id = ?, goal_id = CASE WHEN ? THEN ? ELSE goal_id END
      WHERE agent = ? AND turn_id = ? AND outcome IS NULL AND discarded = 0`)
      .run(kind, dispatchId as string | null, Number(goalId !== undefined), (goalId ?? null) as string | null, agent, turnId);
    const turn = activeTurn(store, agent);
    if (turn?.turn_id === turnId && isId(dispatchId) && (kind === "fabric" || kind === "mixed")) bindDelivery(store, agent, turn.id, dispatchId, items);
    return { ok: true, value: { agent, turnId } };
  },

  "host.turnEnded"(store, actor, { agent, turnId, outcome, kind, startedWith, recovery, dispatchId, goalId }) {
    const error = checkHost(store, actor, agent);
    if (error) return error;
    if (!isId(agent) || !isId(turnId) || !isKind(kind) || !isIds(startedWith) ||
        (outcome !== "completed" && outcome !== "interrupted" && outcome !== "failed")) {
      return refuse("invalid_args", "Supply a turnId, final kind, outcome and startedWith item ids.");
    }
    const turn = store.db.prepare("SELECT * FROM turns WHERE agent = ? AND turn_id = ?").get(agent, turnId) as Turn | undefined;
    if (!turn) return refuse("not_found", "Report the turn start before its end.");
    const value = { agent, turnId };
    if (turn.outcome || turn.discarded) return { ok: true, value };
    const fabric = kind === "fabric" || kind === "mixed";
    if (fabric) {
      if (isId(dispatchId)) bindDelivery(store, agent, turn.id, dispatchId, startedWith);
      // The final echo can correct the provisional dispatch. A confirmed start belongs to exactly one turn.
      store.db.prepare(`UPDATE delivery_items SET turn = ?, started = 1 WHERE started = 0 AND mode <> 'steer'
        AND id IN (SELECT value FROM json_each(?)) AND item IN (SELECT id FROM inbox WHERE agent = ?)`)
        .run(turn.id, JSON.stringify(startedWith), agent);
      acknowledgeStart(store, agent, turn.id);
      // A late binding must count posts already made in this turn, even with an identical or backward host clock.
      store.db.prepare(`UPDATE inbox SET obligation = 'answered', inferred_turn = NULL,
        pending = CASE WHEN pending = 'notice' THEN NULL ELSE pending END
        WHERE obligation = 'open' AND id IN (SELECT item FROM delivery_items WHERE turn = ? AND started = 1)
          AND thread IN (SELECT posted_thread FROM turn_actions WHERE turn = ?)`).run(turn.id, turn.id);
    }
    const starts = new Set(startedWith);
    const receipts = store.db.prepare(`
      SELECT r.id, r.item, r.form, i.kind, i.obligation, i.reminded, i.failures
      FROM delivery_items r JOIN actionable_inbox i ON i.id = r.item WHERE r.turn = ? AND r.mode <> 'steer'
    `).all(turn.id) as Receipt[];
    for (const receipt of receipts) {
      if (receipt.kind === "offer" && receipt.obligation !== "open") continue;
      if (fabric && starts.has(receipt.id)) {
        if (outcome !== "completed") {
          if (receipt.kind === "goal" && recovery === "restart") {
            // A crash has no user turn to release the kickoff. Presence still gates explicit Holds.
            store.db.prepare("UPDATE inbox SET pending = ?, release = 'ready' WHERE id = ?").run(receipt.form, receipt.item);
          } else if (receipt.kind !== "goal" || recovery !== "limit") retry(store, agent, receipt, outcome === "failed");
        }
        else if (kind === "fabric") infer(store, turn.id, receipt);
        else stillOpen(store, receipt.item);
      } else {
        // A folded or omitted item was seen, but never started an attributable turn.
        stillOpen(store, receipt.item);
      }
    }
    if (fabric && outcome === "interrupted") {
      const actions = store.db.prepare("SELECT summary FROM turn_actions WHERE turn = ? ORDER BY rowid").all(turn.id);
      if (actions.length) {
        store.db.prepare("INSERT INTO inbox (agent, kind, summary, origin_turn) VALUES (?, 'interrupt.actions', ?, ?)")
          .run(agent, `Actions that took effect in the interrupted turn: ${actions.map(row => row.summary).join(", ")}.`, turn.id);
      }
    }
    if (turn.kind === "private" || kind === "private") {
      store.db.prepare("UPDATE inbox SET release = 'ready' WHERE agent = ? AND release = 'private'").run(agent);
    }
    store.db.prepare(`UPDATE turns SET kind = ?, observed_kind = NULL, outcome = ?,
      dispatch_id = CASE WHEN ? THEN ? ELSE dispatch_id END, goal_id = CASE WHEN ? THEN ? ELSE goal_id END WHERE id = ?`)
      .run(kind, outcome, Number(dispatchId !== undefined), (dispatchId ?? null) as string | null,
        Number(goalId !== undefined), (goalId ?? null) as string | null, turn.id);
    setBusy(store, agent, false);
    return { ok: true, value };
  },

  "host.turnDiscarded"(store, actor, { agent, turnIds }) {
    const error = checkHost(store, actor, agent);
    if (error) return error;
    if (!isId(agent) || (turnIds !== "all" && (!isIds(turnIds) || !turnIds.length))) {
      return refuse("invalid_args", "Supply turnIds as a list of turn ids or all.");
    }
    const active = activeTurn(store, agent);
    const selected = store.db.prepare(`SELECT id FROM turns WHERE agent = ? AND discarded = 0
      AND (? OR turn_id IN (SELECT value FROM json_each(?)))`).all(agent, Number(turnIds === "all"), JSON.stringify(turnIds));
    const turns = JSON.stringify(selected.map(row => row.id));
    const inTurns = "IN (SELECT value FROM json_each(?))";
    // Rewind the inference, never an actual post or ballot. Leave a more recent delivery outside this rewind alone.
    store.db.prepare(`UPDATE inbox SET obligation = 'open', inferred_turn = NULL WHERE inferred_turn ${inTurns}`).run(turns);
    store.db.prepare(`UPDATE inbox SET obligation = 'answered' WHERE obligation = 'open' AND kind = 'message'
      AND id IN (SELECT item FROM delivery_items WHERE turn ${inTurns}) AND EXISTS
        (SELECT 1 FROM messages m WHERE m.thread = inbox.thread AND m.sender_id = inbox.agent AND m.kind = 'message'
          AND m.number > inbox.number)`).run(turns);
    store.db.prepare(`
      UPDATE inbox SET pending = CASE WHEN obligation = 'open' THEN 'notice' END, release = 'ready'
      WHERE id IN (SELECT r.item FROM delivery_items r WHERE r.turn ${inTurns} AND NOT EXISTS
        (SELECT 1 FROM delivery_items later WHERE later.item = r.item AND later.rowid > r.rowid))
    `).run(turns);
    store.db.prepare(`UPDATE inbox SET pending = NULL WHERE origin_turn ${inTurns}`).run(turns);
    store.db.prepare(`UPDATE turns SET discarded = 1 WHERE id ${inTurns}`).run(turns);
    refreshOffers(store);
    if (active && selected.some(row => row.id === active.id)) setBusy(store, agent, false);
    if (!store.db.prepare("SELECT 1 FROM inbox WHERE agent = ? AND kind = 'turn.discarded' AND pending IS NOT NULL").get(agent)) {
      addNotice(store, agent, "turn.discarded", "Your earlier claims, votes and submissions remain in force; see my_status.");
    }
    store.checkDelivery(agent);
    return { ok: true, value: { agent, turnIds } };
  },
};
