import type { DatabaseSync } from "node:sqlite";
import { RecalledPrompt, DraftContent, mergeDraft, SavedDraft, UserInput, type DraftChange, type DraftSave } from "@terret/protocol";

type GoalActivation = "pending" | "activating" | "stop-pending" | "stopped" | "done";

/** A setup receipt outlives the draft so retrying after a lost reply returns the original submission. */
export class ComposerDraftRepo {
  private readonly db: DatabaseSync;
  constructor(db: DatabaseSync) { this.db = db; }

  listPrompts(harness: string): RecalledPrompt[] {
    return this.db.prepare(`SELECT p.prompt FROM prompt_history p
      JOIN (SELECT MAX(h.rowid) AS latest FROM prompt_history h JOIN sessions s ON s.id = h.session_id
        WHERE s.harness = ? GROUP BY h.text) current ON current.latest = p.rowid
      ORDER BY p.rowid DESC`).all(harness)
      .map(row => RecalledPrompt.parse(JSON.parse(String(row.prompt))));
  }

  recordPrompt(sessionId: string, prompt: RecalledPrompt) {
    if (!prompt.text.trim()) return;
    // Repeating a prompt moves it to the front, including its latest mention paths.
    this.db.prepare("INSERT OR REPLACE INTO prompt_history (session_id, text, prompt) VALUES (?, ?, ?)")
      .run(sessionId, prompt.text, JSON.stringify(prompt));
  }

  getDraft(id: string) {
    const row = this.db.prepare("SELECT draft FROM composer_drafts WHERE id = ?").get(id);
    return row ? SavedDraft.parse(JSON.parse(String(row.draft))) : null;
  }

  listDrafts(): DraftChange[] {
    return this.db.prepare("SELECT id, draft FROM composer_drafts").all().map(row => ({
      id: String(row.id), draft: SavedDraft.parse(JSON.parse(String(row.draft))),
    }));
  }

  saveDraft(edit: DraftSave): DraftChange {
    const { id } = edit;
    const draft = mergeDraft(this.getDraft(id), edit);
    if (!draft) {
      this.db.prepare("DELETE FROM composer_drafts WHERE id = ?").run(id);
      return { id, draft: null };
    }
    const saved = this.db.prepare(`INSERT INTO composer_drafts (id, draft) SELECT ?, ?
      WHERE ? = 'new' OR EXISTS (SELECT 1 FROM sessions WHERE id = ?)
      ON CONFLICT(id) DO UPDATE SET draft = excluded.draft`).run(id, JSON.stringify(draft), id, id);
    return { id, draft: saved.changes ? draft : null };
  }

  sessionGoalId(sessionId: string) {
    const row = this.db.prepare("SELECT id FROM goal_setup WHERE session_id = ?").get(sessionId);
    return row && String(row.id);
  }

  recordGoalSetup(id: string, sessionId: string, objective: string, input: UserInput, content: DraftContent, outputIds: string[], tokenBudget?: number) {
    const result = this.db.prepare(`INSERT INTO goal_setup (id, session_id, objective, input, content, output_ids, token_budget, activation) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending')
      ON CONFLICT(session_id) DO UPDATE SET id = excluded.id, objective = excluded.objective, input = excluded.input,
        content = excluded.content, output_ids = excluded.output_ids, goal_thread = NULL,
        token_budget = excluded.token_budget, activation = excluded.activation
      WHERE goal_setup.sending = 0`)
      .run(id, sessionId, objective, JSON.stringify(input), JSON.stringify(content), JSON.stringify(outputIds), tokenBudget ?? null);
    if (!result.changes) throw new Error("The previous first prompt may already have been sent. Check its history before retrying.");
  }

  goalSetup(id: string) {
    const row = this.db.prepare("SELECT * FROM goal_setup WHERE id = ?").get(id);
    return row && { sessionId: String(row.session_id), objective: String(row.objective), nativeId: row.goal_thread as string | null,
      tokenBudget: row.token_budget === null ? null : Number(row.token_budget), activation: row.activation as GoalActivation,
      input: UserInput.parse(JSON.parse(String(row.input))), content: DraftContent.parse(JSON.parse(String(row.content))),
      outputIds: JSON.parse(String(row.output_ids)) as string[], sending: !!row.sending, sent: !!row.sent };
  }

  pendingGoalStops(): { id: string }[] {
    return this.db.prepare("SELECT id FROM goal_setup WHERE activation = 'stop-pending'").all() as { id: string }[];
  }

  setUnsentGoalBudget(id: string, tokenBudget: number | null) {
    this.db.prepare("UPDATE goal_setup SET token_budget = ? WHERE id = ? AND sending = 0").run(tokenBudget, id);
  }

  beginGoalSend(id: string, input: UserInput, content: DraftContent, outputIds: string[]) {
    this.db.prepare("UPDATE goal_setup SET sending = 1, input = ?, content = ?, output_ids = ? WHERE id = ?")
      .run(JSON.stringify(input), JSON.stringify(content), JSON.stringify(outputIds), id);
  }

  goalWritten(id: string, nativeId: string) {
    this.db.prepare("UPDATE goal_setup SET goal_thread = ? WHERE id = ?").run(nativeId, id);
  }

  finishGoalSend(id: string) {
    this.db.prepare("UPDATE goal_setup SET sending = 1, sent = 1 WHERE id = ?").run(id);
  }

  stopGoalSetup(sessionId: string) {
    return !!this.db.prepare(`UPDATE goal_setup SET activation = CASE WHEN activation = 'activating' THEN 'stop-pending' ELSE 'stopped' END
      WHERE session_id = ? AND activation IN ('pending', 'activating')`).run(sessionId).changes;
  }

  goalActivation(id: string) {
    return this.db.prepare("SELECT activation FROM goal_setup WHERE id = ?").get(id)?.activation as GoalActivation | undefined;
  }

  beginGoalActivation(id: string) {
    this.db.prepare("UPDATE goal_setup SET activation = 'activating' WHERE id = ? AND sent = 1 AND activation = 'pending'").run(id);
  }

  finishGoalActivation(id: string) {
    this.db.prepare(`UPDATE goal_setup SET activation = CASE WHEN activation = 'stop-pending' THEN 'stopped' ELSE 'done' END
      WHERE id = ? AND activation IN ('activating', 'stop-pending')`).run(id);
  }
}
