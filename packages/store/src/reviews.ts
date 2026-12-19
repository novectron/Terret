import { ReviewRecord } from "@terret/protocol";
import type { Store } from "./store.ts";

export class ReviewRepo {
  private readonly store: Store;
  constructor(store: Store) { this.store = store; }

  get(id: string) {
    const row = this.store.db.prepare("SELECT source, data FROM session_reviews WHERE reviewer=?").get(id);
    return row && ReviewRecord.parse({ ...JSON.parse(String(row.data)), source: row.source, reviewer: id });
  }

  list(id: string) {
    return this.store.db.prepare("SELECT reviewer FROM session_reviews WHERE source=? OR reviewer=? ORDER BY rowid DESC")
      .all(id, id).map(row => this.get(String(row.reviewer))!);
  }

  save(review: ReviewRecord) {
    const { reviewer, source, ...data } = ReviewRecord.parse(review);
    this.store.db.prepare(`INSERT INTO session_reviews VALUES (?,?,?)
      ON CONFLICT(reviewer) DO UPDATE SET data=excluded.data`).run(reviewer, source, JSON.stringify(data));
  }
}
