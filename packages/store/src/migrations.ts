import type { DatabaseSync } from "node:sqlite";

declare const __TEST_MIGRATIONS__: boolean;

const initialSchema = { id: 1, name: "release-baseline" };

export function checkInitialMigration(db: DatabaseSync): void {
  const initial = db.prepare("SELECT name FROM _migrations WHERE id = ?").get(initialSchema.id);
  if (initial && initial.name !== initialSchema.name) {
    throw new Error("This data folder was created by a pre-release build; start with a new data folder");
  }
}

/** Ordered, append-only schema migrations. Add a new entry for changes to a shipped schema. */
export const migrations: readonly { id: number; name: string; sql: string }[] = [
  {
    ...initialSchema,
    sql: `
      CREATE TABLE kv (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      ) STRICT;

      CREATE TABLE projects (
        id TEXT PRIMARY KEY,
        path TEXT NOT NULL,
        path_key TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        pinned INTEGER NOT NULL DEFAULT 1 CHECK (pinned IN (0, 1)),
        hidden INTEGER NOT NULL DEFAULT 0 CHECK (hidden IN (0, 1)),
        sync_only INTEGER NOT NULL DEFAULT 0,
        session_defaults TEXT
      ) STRICT;

      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        harness TEXT NOT NULL,
        native_id TEXT,
        cwd TEXT NOT NULL,
        title TEXT NOT NULL,
        settings TEXT NOT NULL,
        usage TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        archived INTEGER NOT NULL DEFAULT 0,
        worktree_path TEXT,
        worktree_branch TEXT,
        worktree_source TEXT,
        core_text_source TEXT,
        auto_resume INTEGER NOT NULL DEFAULT 1 CHECK (auto_resume IN (0, 1)),
        rate_limit_reset_at INTEGER DEFAULT 0,
        limit_resume_at INTEGER,
        had_task_grant INTEGER NOT NULL DEFAULT 0,
        title_chosen INTEGER NOT NULL DEFAULT 0 CHECK (title_chosen IN (0, 1)),
        native_gone INTEGER NOT NULL DEFAULT 0,
        title_sync INTEGER NOT NULL DEFAULT 0,
        archive_sync INTEGER NOT NULL DEFAULT 0,
        shared_worktree_path TEXT,
        shared_worktree_branch TEXT,
        effort_state TEXT,
        team_suggestion_dismissed_at INTEGER,
        stop_generation INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      CREATE INDEX sessions_by_project ON sessions(project_id, updated_at DESC);
      CREATE INDEX sessions_by_native ON sessions(harness, native_id) WHERE native_id IS NOT NULL;

      -- Streaming deltas stay in memory between saved item states.
      CREATE TABLE items (
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        item_id TEXT NOT NULL,
        position INTEGER NOT NULL,
        turn_id TEXT,
        json TEXT NOT NULL,
        PRIMARY KEY (session_id, item_id)
      ) STRICT;
      CREATE INDEX items_by_position ON items(session_id, position);

      -- Git refs keep checkpoint commits alive.
      CREATE TABLE turn_checkpoints (
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        turn_id TEXT NOT NULL,
        before TEXT NOT NULL,
        after TEXT,
        files TEXT,
        team_id TEXT REFERENCES teams(id) ON DELETE SET NULL,
        discarded INTEGER NOT NULL DEFAULT 0,
        started_at INTEGER,
        ended_at INTEGER,
        before_pretaken INTEGER NOT NULL DEFAULT 0,
        overlap_unknown INTEGER NOT NULL DEFAULT 0,
        planning_period TEXT,
        planning_changes TEXT,
        cwd TEXT,
        checkout_branch TEXT,
        inherited INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (session_id, turn_id)
      ) STRICT;
      CREATE INDEX checkpoints_by_planning_period ON turn_checkpoints(team_id, planning_period, session_id)
        WHERE planning_period IS NOT NULL;

      CREATE TABLE teams (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        state TEXT NOT NULL DEFAULT 'active',
        planning_period TEXT
      ) STRICT;

      CREATE TABLE team_members (
        team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
        session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
        display_name TEXT NOT NULL,
        held INTEGER NOT NULL DEFAULT 0 CHECK (held IN (0, 1)),
        joined_at INTEGER NOT NULL,
        held_by_finish INTEGER NOT NULL DEFAULT 0,
        limit_notice_at INTEGER
      ) STRICT;

      CREATE TABLE turn_queue (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        origin TEXT NOT NULL CHECK (origin IN ('fabric', 'private', 'other')),
        input TEXT NOT NULL,
        operation TEXT NOT NULL DEFAULT 'send' CHECK (operation IN ('send', 'compact')),
        compact_instructions TEXT,
        mode TEXT NOT NULL DEFAULT 'queue' CHECK (mode IN ('queue', 'steer', 'interrupt-and-send')),
        sender TEXT,
        client_message_id TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('queued', 'dispatched', 'bound', 'folded', 'done', 'failed')),
        turn_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        limit_deferred INTEGER NOT NULL DEFAULT 0,
        resume_of TEXT,
        scheduled INTEGER NOT NULL DEFAULT 0 CHECK (scheduled IN (0, 1)),
        delegated INTEGER NOT NULL DEFAULT 0 CHECK (delegated IN (0, 1)),
        stop_generation INTEGER NOT NULL DEFAULT 0,
        UNIQUE (session_id, client_message_id)
      ) STRICT;
      CREATE INDEX turn_queue_by_state ON turn_queue(session_id, state, created_at);
      CREATE INDEX turn_queue_by_turn ON turn_queue(session_id, turn_id);
      CREATE UNIQUE INDEX one_limit_continuation ON turn_queue(session_id, resume_of);

      CREATE TABLE fabric_account_limits (
        harness TEXT PRIMARY KEY,
        reset_at INTEGER
      ) STRICT;

      CREATE TABLE fabric_dispatches (
        queue_id TEXT PRIMARY KEY REFERENCES turn_queue(id) ON DELETE CASCADE,
        mode TEXT NOT NULL,
        items TEXT NOT NULL,
        goal_id TEXT
      ) STRICT;

      CREATE TABLE fabric_turns (
        session_id TEXT NOT NULL REFERENCES team_members(session_id) ON DELETE CASCADE,
        turn_id TEXT NOT NULL,
        PRIMARY KEY (session_id, turn_id)
      ) STRICT;
      CREATE TABLE needs_you (
        id TEXT PRIMARY KEY,
        team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
        decision_id TEXT NOT NULL,
        session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
        kind TEXT NOT NULL,
        summary TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        resolved_at INTEGER,
        UNIQUE (team_id, decision_id)
      ) STRICT;

      CREATE TABLE team_unread (
        team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
        thread TEXT NOT NULL,
        number INTEGER NOT NULL,
        PRIMARY KEY (team_id, thread, number)
      ) STRICT;

      -- Keep attribution after a session leaves its team.
      CREATE TABLE team_membership_history (
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
        PRIMARY KEY (session_id, team_id)
      ) STRICT;

      CREATE TABLE team_edits (
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        turn_id TEXT NOT NULL,
        item_id TEXT NOT NULL,
        path TEXT NOT NULL,
        at INTEGER NOT NULL,
        cwd TEXT,
        PRIMARY KEY (session_id, turn_id, item_id, path)
      ) STRICT;
      CREATE INDEX team_edits_by_time ON team_edits(session_id, at);

      CREATE TABLE planning_dismissals (
        team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
        period_id TEXT NOT NULL,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        resolved_at INTEGER NOT NULL,
        PRIMARY KEY (team_id, period_id, session_id)
      ) STRICT;

      CREATE TABLE task_worktrees (
        team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
        task TEXT NOT NULL,
        generation INTEGER NOT NULL,
        folder TEXT NOT NULL,
        branch TEXT NOT NULL,
        base TEXT NOT NULL,
        baseline TEXT,
        created_at INTEGER NOT NULL,
        final_checkpoint TEXT,
        folder_identity TEXT,
        state TEXT NOT NULL CHECK(state IN ('creating','ready','removing','removed')),
        PRIMARY KEY(team_id, task),
        UNIQUE(folder)
      ) STRICT;

      CREATE TABLE review_worktrees (
        team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
        review TEXT NOT NULL,
        task TEXT NOT NULL,
        reviewer TEXT,
        folder TEXT NOT NULL UNIQUE,
        selected_at INTEGER,
        folder_identity TEXT,
        PRIMARY KEY(team_id, review)
      ) STRICT;

      CREATE TABLE worktree_location (
        singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
        path TEXT NOT NULL,
        retry_git INTEGER NOT NULL DEFAULT 0
      ) STRICT;

      CREATE TABLE worktree_alerts (
        id TEXT PRIMARY KEY,
        team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
        task TEXT NOT NULL,
        session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
        kind TEXT NOT NULL,
        summary TEXT NOT NULL,
        details TEXT NOT NULL,
        wait_for_all INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        resolved_at INTEGER
      ) STRICT;

      CREATE TABLE native_entries (
        harness TEXT NOT NULL,
        native_id TEXT NOT NULL,
        project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
        cwd TEXT NOT NULL,
        title TEXT NOT NULL,
        custom_title TEXT,
        created_at INTEGER,
        updated_at INTEGER NOT NULL,
        archived INTEGER NOT NULL,
        removed_at INTEGER,
        can_probe INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY(harness, native_id)
      ) STRICT;
      CREATE INDEX native_entries_by_project ON native_entries(project_id);

      -- A location can be saved before the catalog has an entry for the conversation.
      CREATE TABLE native_locations (
        harness TEXT NOT NULL,
        native_id TEXT NOT NULL,
        cwd TEXT NOT NULL,
        PRIMARY KEY (harness, native_id)
      ) STRICT;

      CREATE TABLE native_location_moves (
        harness TEXT NOT NULL,
        native_id TEXT NOT NULL,
        entry TEXT NOT NULL,
        cwd TEXT NOT NULL,
        committed INTEGER NOT NULL CHECK (committed IN (0, 1)),
        PRIMARY KEY (harness, native_id)
      ) STRICT;

      CREATE TABLE solo_restart_markers (
        session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
        turn_id TEXT NOT NULL
      ) STRICT;

      CREATE TABLE composer_command_outputs (
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        id TEXT NOT NULL,
        command TEXT NOT NULL,
        result TEXT NOT NULL,
        PRIMARY KEY (session_id, id)
      ) STRICT;

      CREATE TABLE document_copies (
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        path TEXT NOT NULL,
        uses INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY(session_id, path)
      ) STRICT;
      CREATE INDEX document_copies_by_path ON document_copies(path);

      CREATE TABLE child_work (
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        id TEXT NOT NULL,
        root_turn_id TEXT,
        json TEXT NOT NULL,
        PRIMARY KEY(session_id, id)
      ) STRICT;

      CREATE TABLE child_items (
        session_id TEXT NOT NULL,
        child_id TEXT NOT NULL,
        id TEXT NOT NULL,
        json TEXT NOT NULL,
        PRIMARY KEY(session_id, child_id, id),
        FOREIGN KEY(session_id, child_id) REFERENCES child_work(session_id, id) ON DELETE CASCADE
      ) STRICT;

      CREATE TABLE turn_usage (
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        turn_id TEXT NOT NULL,
        recorded_at INTEGER NOT NULL,
        amounts TEXT NOT NULL,
        PRIMARY KEY(session_id, turn_id)
      ) STRICT;

      CREATE TABLE usage_limits (
        harness TEXT PRIMARY KEY,
        reading TEXT NOT NULL
      ) STRICT;

      CREATE TABLE session_mcp_servers (
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
        PRIMARY KEY (session_id, name)
      ) STRICT;

      CREATE TABLE turn_completions (
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        turn_id TEXT NOT NULL,
        completion TEXT NOT NULL,
        PRIMARY KEY (session_id, turn_id)
      ) STRICT;

      CREATE TABLE composer_drafts (
        id TEXT PRIMARY KEY,
        draft TEXT NOT NULL
      ) STRICT;

      CREATE TABLE goal_setup (
        id TEXT PRIMARY KEY,
        session_id TEXT UNIQUE NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        objective TEXT NOT NULL,
        input TEXT NOT NULL,
        content TEXT NOT NULL,
        output_ids TEXT NOT NULL,
        goal_thread TEXT,
        sending INTEGER NOT NULL DEFAULT 0,
        sent INTEGER NOT NULL DEFAULT 0,
        token_budget INTEGER,
        activation TEXT NOT NULL
      ) STRICT;

      CREATE TABLE fabric_activity (
        team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        turn_id TEXT NOT NULL,
        outcome TEXT NOT NULL,
        UNIQUE (team_id, session_id, turn_id)
      ) STRICT;

      CREATE TABLE session_rulebooks (
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        native_id TEXT NOT NULL,
        version TEXT NOT NULL,
        turn_id TEXT,
        via_prompt INTEGER NOT NULL,
        PRIMARY KEY (session_id, native_id)
      ) STRICT;

      CREATE TABLE prompt_history (
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        text TEXT NOT NULL,
        prompt TEXT NOT NULL,
        UNIQUE(session_id, text)
      ) STRICT;

      CREATE TABLE handoff_recovery (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        source TEXT NOT NULL,
        destination TEXT NOT NULL,
        worktree TEXT NOT NULL,
        git_dir TEXT NOT NULL,
        phase TEXT NOT NULL CHECK (phase IN ('preparing', 'cleaning', 'retained')),
        backup TEXT
      ) STRICT;

      CREATE TABLE native_team_suggestion_dismissals (
        harness TEXT NOT NULL,
        native_id TEXT NOT NULL,
        dismissed_at INTEGER NOT NULL,
        PRIMARY KEY (harness, native_id)
      ) STRICT;

      CREATE TABLE schedules (
        id TEXT PRIMARY KEY,
        spec TEXT NOT NULL,
        next_due INTEGER,
        paused INTEGER NOT NULL DEFAULT 0
      ) STRICT;

      CREATE TABLE scheduled_runs (
        schedule_id TEXT NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
        due INTEGER NOT NULL,
        state TEXT NOT NULL,
        session_id TEXT,
        queue_id TEXT,
        turn_id TEXT,
        detail TEXT,
        PRIMARY KEY (schedule_id, due)
      ) STRICT;

      CREATE TABLE delegations (
        id TEXT PRIMARY KEY,
        parent_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        request_id TEXT NOT NULL,
        spec TEXT NOT NULL,
        parent_turn TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('reserved', 'ready', 'failed', 'stopped', 'deleted')),
        detail TEXT,
        UNIQUE (parent_id, request_id)
      ) STRICT;

      CREATE TABLE delegation_receipts (
        parent_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        request_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        task_id TEXT NOT NULL REFERENCES delegations(id) ON DELETE CASCADE,
        payload TEXT NOT NULL,
        delivery_id TEXT NOT NULL,
        PRIMARY KEY (parent_id, request_id, kind)
      ) STRICT;

      CREATE TRIGGER delete_session_draft AFTER DELETE ON sessions BEGIN
        DELETE FROM composer_drafts WHERE id = OLD.id;
      END;

      CREATE TRIGGER remember_team_membership AFTER INSERT ON team_members BEGIN
        INSERT OR IGNORE INTO team_membership_history VALUES (NEW.session_id, NEW.team_id);
        -- An existing checkpoint can be the team's first baseline when a session joins.
        UPDATE turn_checkpoints SET team_id = NEW.team_id WHERE session_id = NEW.session_id AND team_id IS NULL AND discarded = 0;
      END;
    `,
  },
  {
    id: 2, name: "message-search",
    sql: `
      ALTER TABLE items ADD COLUMN search_text TEXT;
      CREATE INDEX pending_message_search ON items(session_id)
        WHERE search_text IS NULL AND json_extract(json, '$.kind') IN ('user_message', 'assistant_message', 'plan');
    `,
  },
  {
    id: 3, name: "project-scripts",
    sql: "ALTER TABLE projects ADD COLUMN scripts TEXT;",
  },
  {
    id: 4, name: "session-continuations",
    sql: `CREATE TABLE session_continuations (
      session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
      source_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      request_id TEXT NOT NULL UNIQUE
    );`,
  },
  {
    id: 5, name: "session-reviews",
    sql: `CREATE TABLE session_reviews (
      reviewer TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
      source TEXT REFERENCES sessions(id) ON DELETE SET NULL,
      data TEXT NOT NULL
    );
    CREATE INDEX session_reviews_source ON session_reviews(source);`,
  },
  {
    id: 6, name: "team-steer-target",
    sql: "ALTER TABLE fabric_dispatches ADD COLUMN steer_turn TEXT;",
  },
  // The release-test build stands in for the next release without reserving a schema ID.
  ...(typeof __TEST_MIGRATIONS__ !== "undefined" && __TEST_MIGRATIONS__
    ? [{ id: 1_000_000, name: "release-test-only", sql: "CREATE TABLE release_test (id INTEGER PRIMARY KEY)" }] : []),
];
