import type { NeedsYouItem } from "@terret/protocol";
import type { DatabaseSync } from "node:sqlite";

const columns = `id, team_id AS teamId, task AS taskId, session_id AS sessionId, kind, summary, details, created_at AS createdAt, resolved_at AS resolvedAt`;
type Row = Pick<NeedsYouItem, "id" | "teamId" | "sessionId" | "summary" | "kind" | "createdAt" | "resolvedAt"> & { taskId: string; details: string };
function item({ details, ...row }: Row): NeedsYouItem {
  return { ...row, decisionId: null, ...JSON.parse(details) };
}

export class WorktreeAlertRepo {
  private readonly db: DatabaseSync;
  constructor(db: DatabaseSync) { this.db = db; }

  list(team?: string) {
    const rows = this.db.prepare(`SELECT ${columns} FROM worktree_alerts WHERE resolved_at IS NULL AND (? IS NULL OR team_id = ?)`)
      .all(team ?? null, team ?? null) as Row[];
    return rows.map(item);
  }
  waiting(team: string, task: string) {
    return !!this.db.prepare("SELECT 1 FROM worktree_alerts WHERE team_id = ? AND task = ? AND wait_for_all AND resolved_at IS NULL").get(team, task);
  }
  put(team: string, task: string, agent: string | null, kind: string, summary: string,
    details: Pick<NeedsYouItem, "paths">, key = task, waitForAll = false) {
    const id = [team, kind, key].join("/");
    const row = this.db.prepare(`INSERT INTO worktree_alerts(id, team_id, task, session_id, kind, summary, details, wait_for_all, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET session_id = excluded.session_id,
      details = excluded.details, summary = excluded.summary, wait_for_all = max(wait_for_all, excluded.wait_for_all), resolved_at = NULL
      WHERE details <> excluded.details OR summary <> excluded.summary OR wait_for_all < excluded.wait_for_all
        OR session_id IS NOT excluded.session_id OR resolved_at IS NOT NULL RETURNING ${columns}`)
      .get(id, team, task, agent, kind, summary, JSON.stringify(details), Number(waitForAll), Date.now()) as Row | undefined;
    return row && item(row);
  }
  dismiss(id: string) {
    const row = this.db.prepare(`UPDATE worktree_alerts SET resolved_at = ? WHERE id = ? AND resolved_at IS NULL RETURNING ${columns}`)
      .get(Date.now(), id) as Row | undefined;
    return row && item(row);
  }
  warning(team: string, agent: string) {
    return this.db.prepare("SELECT summary FROM worktree_alerts WHERE team_id = ? AND session_id = ? AND kind = 'main_copy' AND resolved_at IS NULL ORDER BY created_at DESC LIMIT 1")
      .get(team, agent)?.summary as string | undefined;
  }
}
