import type { DatabaseSync } from "node:sqlite";

export class SessionSettingsRepo {
  private readonly db: DatabaseSync;
  constructor(db: DatabaseSync) { this.db = db; }

  effortState(id: string): unknown {
    const state = this.db.prepare("SELECT effort_state FROM sessions WHERE id = ?").get(id)?.effort_state;
    return typeof state === "string" ? JSON.parse(state) : undefined;
  }

  saveEffortState(id: string, state: unknown): void {
    this.db.prepare("UPDATE sessions SET effort_state = ? WHERE id = ?").run(JSON.stringify(state), id);
  }

  inheritEffortState(parent: string, child: string): void {
    this.db.prepare("UPDATE sessions SET effort_state = (SELECT effort_state FROM sessions WHERE id = ?) WHERE id = ?").run(parent, child);
  }

  mcpChoices(sessionId: string): Record<string, boolean> {
    const rows = this.db.prepare("SELECT name, enabled FROM session_mcp_servers WHERE session_id = ?").all(sessionId);
    return Object.fromEntries(rows.map(row => [String(row.name), !!row.enabled]));
  }

  setMcpChoice(sessionId: string, name: string, enabled: boolean | null): void {
    if (enabled === null) {
      this.db.prepare("DELETE FROM session_mcp_servers WHERE session_id = ? AND name = ?").run(sessionId, name);
      return;
    }
    this.db.prepare(`INSERT INTO session_mcp_servers (session_id, name, enabled) VALUES (?, ?, ?)
      ON CONFLICT(session_id, name) DO UPDATE SET enabled = excluded.enabled`).run(sessionId, name, Number(enabled));
  }

  hadTaskGrant(sessionId: string): boolean {
    return !!this.db.prepare("SELECT had_task_grant FROM sessions WHERE id = ?").get(sessionId)?.had_task_grant;
  }

  setTaskGrant(sessionId: string, granted: boolean): void {
    this.db.prepare("UPDATE sessions SET had_task_grant = ? WHERE id = ? AND had_task_grant <> ?").run(Number(granted), sessionId, Number(granted));
  }

  rulebook(sessionId: string, nativeId: string) {
    return this.db.prepare("SELECT version, turn_id AS turnId, via_prompt AS viaPrompt FROM session_rulebooks WHERE session_id = ? AND native_id = ?")
      .get(sessionId, nativeId) as { version: string; turnId: string | null; viaPrompt: number } | undefined;
  }

  saveRulebook(sessionId: string, nativeId: string, version: string, turnId: string | null, viaPrompt: boolean): void {
    this.db.prepare(`INSERT INTO session_rulebooks VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(session_id, native_id) DO UPDATE SET version = excluded.version, turn_id = excluded.turn_id, via_prompt = excluded.via_prompt`)
      .run(sessionId, nativeId, version, turnId, Number(viaPrompt));
  }

  invalidateRulebook(sessionId: string, nativeId: string, dropped?: readonly string[]): void {
    this.db.prepare(`UPDATE session_rulebooks SET turn_id = NULL WHERE session_id = ? AND native_id = ?
      AND (? OR turn_id IN (SELECT value FROM json_each(?)))`).run(sessionId, nativeId, Number(dropped === undefined), JSON.stringify(dropped ?? []));
  }
}
