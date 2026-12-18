import { withoutSecretAnswers, type ChildTranscript, type ChildWork, type Item, type TurnCompletion } from "@terret/protocol";
import type { Store } from "./store.ts";

export const agentReplyCondition = `(json_extract(json, '$.kind') = 'question' OR
  (json_extract(json, '$.kind') = 'assistant_message' AND json_extract(json, '$.text') <> ''))`;

export class ItemsRepo {
  private readonly store: Store;

  constructor(store: Store) {
    this.store = store;
  }

  private get db() { return this.store.db; }

  saveChild(sessionId: string, child: ChildWork): void {
    this.db.prepare(`INSERT INTO child_work VALUES (?, ?, ?, ?) ON CONFLICT(session_id, id)
      DO UPDATE SET root_turn_id=excluded.root_turn_id, json=excluded.json`).run(sessionId, child.id, child.rootTurnId, JSON.stringify(child));
  }

  saveChildItem(sessionId: string, childId: string, item: Item): void {
    this.db.prepare(`INSERT INTO child_items VALUES (?, ?, ?, ?) ON CONFLICT(session_id, child_id, id)
      DO UPDATE SET json=excluded.json`).run(sessionId, childId, item.id, JSON.stringify(withoutSecretAnswers(item)));
  }

  saveChildHistory(sessionId: string, { items, ...child }: ChildTranscript) {
    this.saveChild(sessionId, child);
    for (const item of items) this.saveChildItem(sessionId, child.id, item);
  }

  listChildren(sessionId: string): ChildTranscript[] {
    const items = this.db.prepare("SELECT json FROM child_items WHERE session_id=? AND child_id=? ORDER BY rowid");
    return this.db.prepare("SELECT id, json FROM child_work WHERE session_id=? ORDER BY rowid").all(sessionId)
      .map(row => ({ ...JSON.parse(String(row.json)), items: items.all(sessionId, row.id!).map(i => JSON.parse(String(i.json))) }));
  }

  childFolders(): string[] {
    return this.db.prepare("SELECT DISTINCT json_extract(json, '$.cwd') AS cwd FROM child_work WHERE json_type(json, '$.cwd') = 'text'")
      .all().map(row => String(row.cwd));
  }

  /** Materialize visible text once, including for imported chats. Yield between batches. */
  async searchMessages(sessionIds: string[], needle: string, visible: (item: Item) => string) {
    const ids = JSON.stringify(sessionIds);
    const pending = this.db.prepare(`SELECT rowid, json FROM items WHERE session_id IN (SELECT value FROM json_each(?))
      AND search_text IS NULL AND json_extract(json, '$.kind') IN ('user_message', 'assistant_message', 'plan') LIMIT 64`);
    const save = this.db.prepare("UPDATE items SET search_text = ? WHERE rowid = ?");
    for (;;) {
      const batch = pending.all(ids);
      if (!batch.length) break;
      this.store.transaction(() => {
        for (const row of batch) save.run(visible(JSON.parse(String(row.json))).toLocaleLowerCase(), row.rowid!);
      });
      if (batch.length < 64) break;
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    // Keep one result per chat. Find in conversation handles the remaining matches.
    return this.db.prepare(`SELECT session_id, item_id, json, max(position) FROM items
      WHERE session_id IN (SELECT value FROM json_each(?)) AND instr(search_text, ?) > 0
      GROUP BY session_id`).all(ids, needle).map(row => ({
        sessionId: String(row.session_id), itemId: String(row.item_id), text: visible(JSON.parse(String(row.json))),
      }));
  }

  contextPage(sessionId: string, position: number, forward: boolean) {
    const rows = this.db.prepare(`SELECT position, json FROM items WHERE session_id = ?
      AND position ${forward ? ">" : "<"} ? AND json_extract(json,'$.kind') IN ('user_message','assistant_message','plan')
      ORDER BY position ${forward ? "ASC" : "DESC"} LIMIT 32`).all(sessionId, position);
    return rows.map(row => ({ position: Number(row.position), item: JSON.parse(String(row.json)) as Item }));
  }

  contextAnchor(sessionId: string, itemId: string) {
    const row = this.db.prepare("SELECT position,json FROM items WHERE session_id=? AND item_id=?").get(sessionId, itemId);
    return row && { position: Number(row.position), item: JSON.parse(String(row.json)) as Item };
  }

  listItems(sessionId: string): unknown[] {
    return (this.db.prepare("SELECT json FROM items WHERE session_id = ? ORDER BY position").all(sessionId) as { json: string }[]).map((r) => JSON.parse(r.json));
  }

  listTurnItems(sessionId: string, turnId: string): unknown[] {
    return (this.db.prepare("SELECT json FROM items WHERE session_id = ? AND turn_id = ? ORDER BY position")
      .all(sessionId, turnId) as { json: string }[]).map(row => JSON.parse(row.json));
  }

  saveTurnCompletion(sessionId: string, turnId: string, completion: TurnCompletion): void {
    this.db.prepare(`INSERT INTO turn_completions VALUES (?, ?, ?)
      ON CONFLICT(session_id, turn_id) DO UPDATE SET completion = excluded.completion`).run(sessionId, turnId, JSON.stringify(completion));
  }

  listTurnCompletions(sessionId: string): Record<string, TurnCompletion> | undefined {
    const rows = this.db.prepare("SELECT turn_id, completion FROM turn_completions WHERE session_id = ?")
      .all(sessionId) as { turn_id: string; completion: string }[];
    if (rows.length) return Object.fromEntries(rows.map(row => [row.turn_id, JSON.parse(row.completion)]));
  }

  getTurnCompletion(sessionId: string, turnId: string): TurnCompletion | undefined {
    const row = this.db.prepare("SELECT completion FROM turn_completions WHERE session_id = ? AND turn_id = ?")
      .get(sessionId, turnId) as { completion: string } | undefined;
    return row && JSON.parse(row.completion);
  }

  hasModelPrompt(sessionId: string): boolean {
    // Imported prompts may have no Terret dispatch receipt.
    return !!this.db.prepare(`SELECT 1 FROM items WHERE session_id = ? AND turn_id IS NOT NULL
      AND json_extract(json, '$.kind') = 'user_message' AND json_extract(json, '$.status') = 'completed'
      UNION ALL SELECT 1 FROM turn_queue WHERE session_id = ? AND turn_id IS NOT NULL AND operation = 'send'
      AND state IN ('bound', 'done', 'failed') LIMIT 1`).get(sessionId, sessionId);
  }

  /** A prompt or an empty streaming placeholder can precede the CLI's first saved reply. */
  hasAgentReply(sessionId: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM items WHERE session_id = ? AND ${agentReplyCondition} LIMIT 1`).get(sessionId);
  }

  /** Inserts or replaces an item, keeping its original position. */
  upsertItem(sessionId: string, itemId: string, turnId: string | null, item: unknown): void {
    this.db
      .prepare(
        `INSERT INTO items (session_id, item_id, position, turn_id, json)
         VALUES (?, ?, (SELECT COALESCE(MAX(position), 0) + 1 FROM items WHERE session_id = ?), ?, ?)
         ON CONFLICT(session_id, item_id) DO UPDATE SET json = excluded.json, turn_id = excluded.turn_id, search_text = NULL`,
      )
      .run(sessionId, itemId, sessionId, turnId, JSON.stringify(withoutSecretAnswers(item)));
  }

  /** Reuse the snapshot items' positions so rows absent from it keep their slots. */
  reorderTurnItems(sessionId: string, turnId: string, order: readonly string[]): void {
    const rows = this.db.prepare(`SELECT item_id AS id, position FROM items WHERE session_id = ? AND turn_id = ?
      AND item_id IN (SELECT value FROM json_each(?)) ORDER BY position`)
      .all(sessionId, turnId, JSON.stringify(order)) as { id: string; position: number }[];
    const saved = new Set(rows.map(row => row.id));
    const ordered = [...new Set(order)].filter(id => saved.has(id));
    const move = this.db.prepare("UPDATE items SET position = ? WHERE session_id = ? AND item_id = ?");
    rows.forEach(({ id, position }, index) => {
      if (id !== ordered[index]) move.run(position, sessionId, ordered[index]!);
    });
  }

  /** Removes the items of the given turns (rewind). */
  deleteTurns(sessionId: string, turnIds: string[]): void {
    if (!turnIds.length) return;
    const stmt = this.db.prepare("DELETE FROM items WHERE session_id = ? AND turn_id = ?");
    this.store.transaction(() => {
      const children = this.db.prepare("DELETE FROM child_work WHERE session_id=? AND root_turn_id=?");
      const completion = this.db.prepare("DELETE FROM turn_completions WHERE session_id = ? AND turn_id = ?");
      for (const t of turnIds) {
        stmt.run(sessionId, t);
        children.run(sessionId, t);
        completion.run(sessionId, t);
      }
    });
  }

  clearItems(sessionId: string): void {
    this.store.transaction(() => {
      this.db.prepare("DELETE FROM child_work WHERE session_id=?").run(sessionId);
      this.db.prepare("DELETE FROM items WHERE session_id = ?").run(sessionId);
      this.db.prepare("DELETE FROM turn_completions WHERE session_id = ?").run(sessionId);
    });
  }
}
