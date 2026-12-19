import { ReviewRepo } from "./reviews.ts";
import { ProjectsRepo } from "./projects.ts";
import { SessionsRepo } from "./sessions.ts";
import { HandoffRepo } from "./handoffs.ts";
import { ItemsRepo } from "./items.ts";
import { SessionSettingsRepo } from "./session-settings.ts";
import { TeamRepo } from "./teams.ts";
import { TurnQueueRepo } from "./turn-queue.ts";
import { CommandOutputRepo } from "./command-outputs.ts";
import { TeamDeliveryRepo } from "./team-deliveries.ts";
import { TeamPlanningRepo } from "./team-planning.ts";
import { WorktreeAlertRepo } from "./worktree-alerts.ts";
import { WorktreeRepo } from "./worktrees.ts";
import { CheckpointRepo } from "./checkpoints.ts";
import { ComposerDraftRepo } from "./composer-drafts.ts";
import { DelegationRepo } from "./delegation.ts";
import { NativeHistoryRepo } from "./native-history.ts";
import { ScheduleRepo } from "./schedules.ts";
import type { Store } from "./store.ts";
import { UsageHistoryRepo } from "./usage-history.ts";

function createRepos(store: Store) {
  const { db } = store;
  const native = new NativeHistoryRepo(db);
  const delegation = new DelegationRepo(db);
  const queue = new TurnQueueRepo(store, delegation);
  return {
    reviews: new ReviewRepo(store),
    projects: new ProjectsRepo(store, native),
    sessions: new SessionsRepo(store, native, delegation),
    handoffs: new HandoffRepo(db),
    items: new ItemsRepo(store),
    sessionSettings: new SessionSettingsRepo(db),
    teams: new TeamRepo(store, queue),
    queue,
    checkpoints: new CheckpointRepo(db),
    native,
    usage: new UsageHistoryRepo(db),
    drafts: new ComposerDraftRepo(db),
    delegation,
    schedules: new ScheduleRepo(store),
    commandOutputs: new CommandOutputRepo(db),
    teamDeliveries: new TeamDeliveryRepo(store),
    planning: new TeamPlanningRepo(db),
    worktreeAlerts: new WorktreeAlertRepo(db),
    worktrees: new WorktreeRepo(store),
  } as const;
}

export interface Repos extends ReturnType<typeof createRepos> {}

export class Repos {
  private readonly store: Store;

  constructor(store: Store) {
    this.store = store;
    Object.assign(this, createRepos(store));
  }

  transaction<T>(fn: () => T): T {
    return this.store.transaction(fn);
  }
}
