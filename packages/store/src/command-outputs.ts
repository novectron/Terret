import type { DatabaseSync } from "node:sqlite";

type CommandOutput = { id: string; command: string; result: string };

export class CommandOutputRepo {
  private readonly db: DatabaseSync;
  constructor(db: DatabaseSync) { this.db = db; }

  list(sessionId: string): CommandOutput[] {
    return this.db.prepare("SELECT id, command, result FROM composer_command_outputs WHERE session_id = ? ORDER BY rowid")
      .all(sessionId) as CommandOutput[];
  }

  insert(sessionId: string, { id, command, result }: CommandOutput): void {
    this.db.prepare("INSERT INTO composer_command_outputs (session_id, id, command, result) VALUES (?, ?, ?, ?)")
      .run(sessionId, id, command, result);
  }

  remove(sessionId: string, ids: Iterable<string>): void {
    this.db.prepare("DELETE FROM composer_command_outputs WHERE session_id = ? AND id IN (SELECT value FROM json_each(?))")
      .run(sessionId, JSON.stringify([...ids]));
  }
}
