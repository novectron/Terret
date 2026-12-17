import type { NeedsYouItem } from "@terret/protocol";
import type { Repos } from "@terret/store";
import type { Notify } from "./live-team.ts";

export class WorktreeAlerts {
  private readonly alerts: Repos["worktreeAlerts"];
  private readonly notify: Notify;

  constructor(alerts: Repos["worktreeAlerts"], notify: Notify) {
    this.alerts = alerts;
    this.notify = notify;
  }

  list(team?: string) { return this.alerts.list(team); }

  waiting(team: string, task: string) { return this.alerts.waiting(team, task); }

  put(team: string, task: string, agent: string | null, kind: string, summary: string,
    details: Pick<NeedsYouItem, "paths">, key = task, waitForAll = false, live?: Pick<NeedsYouItem, "prerequisites">) {
    const card = this.alerts.put(team, task, agent, kind, summary, details, key, waitForAll);
    if (card) this.notify("needsYou.updated", live ? { ...card, ...live } : card);
  }
  dismiss(id: string) {
    const card = this.alerts.dismiss(id);
    if (card) this.notify("needsYou.updated", card);
    return !!card;
  }
  warning(team: string, agent: string) {
    return this.alerts.warning(team, agent);
  }
}
