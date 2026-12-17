export const migrations = [
  {
    id: 1,
    name: "team-schema",
    sql: `
      CREATE TABLE dispatch_results (
        actor  TEXT NOT NULL,
        key    TEXT NOT NULL,
        result TEXT NOT NULL,
        PRIMARY KEY (actor, key)
      ) STRICT;

      CREATE TABLE outbox (
        sequence   INTEGER PRIMARY KEY,
        id         TEXT NOT NULL UNIQUE,
        kind       TEXT NOT NULL,
        payload    TEXT NOT NULL,
        created_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE participants (
        id           TEXT PRIMARY KEY,
        display_name TEXT NOT NULL,
        name_key     TEXT NOT NULL UNIQUE,
        role         TEXT NOT NULL CHECK (role IN ('Contributor', 'Implementor', 'Reviewer', 'Administrator', 'Supervisor')),
        removed      INTEGER NOT NULL DEFAULT 0 CHECK (removed IN (0, 1))
      ) STRICT;

      CREATE TABLE threads (
        name       TEXT PRIMARY KEY,
        source     TEXT NOT NULL CHECK (source IN ('user', 'agent', 'decision', 'task')),
        creator_id TEXT REFERENCES participants(id),
        dm         INTEGER NOT NULL DEFAULT 0 CHECK (dm IN (0, 1)),
        closed     INTEGER NOT NULL DEFAULT 0 CHECK (closed IN (0, 1)),
        planning   INTEGER NOT NULL DEFAULT 0 CHECK (planning IN (0, 1)),
        CHECK (name <> 'general' OR closed = 0),
        CHECK (dm = 0 OR (source = 'agent' AND creator_id IS NOT NULL))
      ) STRICT;

      CREATE TABLE thread_members (
        thread         TEXT NOT NULL REFERENCES threads(name),
        participant_id TEXT NOT NULL REFERENCES participants(id),
        PRIMARY KEY (thread, participant_id)
      ) STRICT;

      CREATE TABLE presence (
        agent TEXT PRIMARY KEY REFERENCES participants(id),
        state TEXT NOT NULL CHECK (state IN ('offline', 'idle', 'working', 'blocked', 'held', 'error')),
        -- Subagents still running after the turn. They keep the team from counting as idle; delivery ignores them.
        background INTEGER NOT NULL DEFAULT 0 CHECK (background IN (0, 1))
      ) STRICT;

      CREATE TABLE decisions (
        id           TEXT PRIMARY KEY,
        kind         TEXT NOT NULL CHECK (kind IN ('goal', 'plan', 'new_task', 'dismiss_task', 'chunks', 'change_task', 'assign',
                                                   'role', 'join', 'switch_mode', 'dispute', 'finish')),
        body         TEXT NOT NULL CHECK (json_valid(body)),
        raiser_agent TEXT REFERENCES participants(id),
        state        TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'approved', 'rejected', 'stale')),
        decided_by   TEXT CHECK (decided_by = 'user'),
        reason       TEXT,
        escalated    INTEGER NOT NULL DEFAULT 0 CHECK (escalated IN (0, 1)),
        decided_by_agent TEXT REFERENCES participants(id),
        thread TEXT REFERENCES threads(name),
        finish_ready INTEGER NOT NULL DEFAULT 0 CHECK (finish_ready IN (0, 1))
      ) STRICT;

      CREATE TABLE goal (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        text      TEXT NOT NULL,
        state     TEXT NOT NULL CHECK (state IN ('active', 'done')),
        decision  TEXT REFERENCES decisions(id)
      ) STRICT;

      CREATE TABLE votes (
        decision TEXT PRIMARY KEY REFERENCES decisions(id),
        state    TEXT NOT NULL CHECK (state IN ('open', 'passed', 'failed', 'canceled'))
      ) STRICT;

      CREATE TABLE vote_voters (
        decision TEXT NOT NULL REFERENCES votes(decision),
        agent    TEXT NOT NULL REFERENCES participants(id),
        answer   TEXT CHECK (answer IN ('yes', 'no', 'abstain')),
        reason   TEXT,
        PRIMARY KEY (decision, agent)
      ) STRICT;

      CREATE TABLE timers (
        kind         TEXT NOT NULL,
        subject      TEXT NOT NULL,
        remaining_ms INTEGER NOT NULL CHECK (remaining_ms >= 0),
        PRIMARY KEY (kind, subject)
      ) STRICT;

      CREATE TABLE team_identity (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        user_name TEXT NOT NULL,
        mode TEXT NOT NULL DEFAULT 'normal' CHECK (mode IN ('normal', 'planning')),
        default_workspace TEXT NOT NULL DEFAULT 'shared' CHECK(default_workspace IN ('shared','worktree')),
        approved_plan TEXT REFERENCES decisions(id)
      ) STRICT;

      CREATE TABLE attention (
        agent      TEXT NOT NULL REFERENCES participants(id),
        thread     TEXT NOT NULL REFERENCES threads(name),
        follow     INTEGER NOT NULL DEFAULT 0 CHECK (follow IN (0, 1)),
        preference TEXT CHECK (preference IN ('wake', 'steer', 'wait')),
        PRIMARY KEY (agent, thread)
      ) STRICT;

      CREATE TABLE turns (
        id          INTEGER PRIMARY KEY,
        agent       TEXT NOT NULL REFERENCES participants(id),
        turn_id     TEXT NOT NULL,
        dispatch_id TEXT,
        kind        TEXT NOT NULL CHECK (kind IN ('fabric', 'mixed', 'private', 'other')),
        observed_kind TEXT CHECK (observed_kind IN ('fabric', 'mixed', 'private', 'other')),
        goal_id     TEXT REFERENCES decisions(id),
        outcome     TEXT CHECK (outcome IN ('completed', 'interrupted', 'failed')),
        discarded   INTEGER NOT NULL DEFAULT 0 CHECK (discarded IN (0, 1)),
        UNIQUE (agent, turn_id)
      ) STRICT;

      CREATE TABLE turn_actions (
        turn          INTEGER NOT NULL REFERENCES turns(id),
        summary       TEXT NOT NULL,
        posted_thread TEXT REFERENCES threads(name)
      ) STRICT;

      CREATE TABLE inbox (
        id         INTEGER PRIMARY KEY,
        agent      TEXT NOT NULL REFERENCES participants(id),
        kind       TEXT NOT NULL,
        thread     TEXT REFERENCES threads(name),
        number     INTEGER,
        decision   TEXT REFERENCES decisions(id),
        voter      TEXT REFERENCES participants(id),
        summary    TEXT,
        direct     INTEGER NOT NULL DEFAULT 1 CHECK (direct IN (0, 1)),
        seen       INTEGER NOT NULL DEFAULT 0 CHECK (seen IN (0, 1)),
        acknowledged INTEGER NOT NULL DEFAULT 0 CHECK (acknowledged IN (0, 1)),
        pending    TEXT DEFAULT 'item' CHECK (pending IN ('item', 'notice')),
        release    TEXT NOT NULL DEFAULT 'ready' CHECK (release IN ('ready', 'private', 'backoff')),
        obligation TEXT CHECK (obligation IN ('open', 'answered', 'no_reply')),
        inferred_turn INTEGER REFERENCES turns(id),
        origin_turn INTEGER REFERENCES turns(id),
        reminded   INTEGER NOT NULL DEFAULT 0 CHECK (reminded IN (0, 1)),
        failures   INTEGER NOT NULL DEFAULT 0,
        task       TEXT REFERENCES tasks(id),
        FOREIGN KEY (thread, number) REFERENCES messages(thread, number),
        UNIQUE (agent, thread, number)
      ) STRICT;

      CREATE TABLE delivery_items (
        id          TEXT PRIMARY KEY,
        dispatch_id TEXT NOT NULL,
        item        INTEGER NOT NULL REFERENCES inbox(id),
        mode        TEXT NOT NULL CHECK (mode IN ('wake', 'steer', 'queue')),
        form        TEXT NOT NULL CHECK (form IN ('item', 'notice')),
        started     INTEGER NOT NULL DEFAULT 0 CHECK (started IN (0, 1)),
        versions    TEXT NOT NULL CHECK (json_type(versions) = 'array'),
        turn        INTEGER REFERENCES turns(id)
      ) STRICT;

      CREATE TABLE messages (
        thread      TEXT NOT NULL REFERENCES threads(name),
        number      INTEGER NOT NULL CHECK (number > 0),
        sender_kind TEXT NOT NULL CHECK (sender_kind IN ('user', 'agent')),
        sender_id   TEXT REFERENCES participants(id),
        text        TEXT NOT NULL,
        refs        TEXT NOT NULL DEFAULT '[]' CHECK (json_type(refs) = 'array'),
        file_origin TEXT,
        needs_reply INTEGER NOT NULL CHECK (needs_reply IN (0, 1)),
        tagged      TEXT NOT NULL,
        created_at  INTEGER NOT NULL,
        kind        TEXT NOT NULL DEFAULT 'message' CHECK (kind IN ('message', 'notice')),
        PRIMARY KEY (thread, number),
        CHECK ((sender_kind = 'agent') = (sender_id IS NOT NULL))
      ) STRICT;

      CREATE TABLE tasks (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, criteria TEXT NOT NULL, expected_paths TEXT NOT NULL,
        required_reviews INTEGER CHECK (required_reviews > 0),
        decision TEXT REFERENCES decisions(id), parent TEXT REFERENCES tasks(id),
        baseline TEXT REFERENCES submissions(id), default_reviewer TEXT REFERENCES participants(id),
        thread TEXT REFERENCES threads(name), submission TEXT REFERENCES submissions(id),
        state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open','in_progress','in_review','complete','dismissed')),
        acceptance_request TEXT, accepted_revision TEXT,
        base_commit TEXT, base_at INTEGER, base_assignment INTEGER, started_at INTEGER,
        workspace_override TEXT CHECK (workspace_override IN ('shared','worktree')),
        started_workspace TEXT CHECK (started_workspace IN ('shared','worktree')),
        merged_revision TEXT
      ) STRICT;

      CREATE TABLE accepted_work (
        revision TEXT PRIMARY KEY, task TEXT NOT NULL REFERENCES tasks(id)
      ) STRICT;

      CREATE TABLE task_dependencies (
        task TEXT NOT NULL REFERENCES tasks(id), prerequisite TEXT NOT NULL REFERENCES tasks(id),
        flagged INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (task, prerequisite), CHECK (task <> prerequisite)
      ) STRICT;

      CREATE TABLE task_implementors (
        task TEXT NOT NULL REFERENCES tasks(id), agent TEXT NOT NULL REFERENCES participants(id),
        active INTEGER NOT NULL CHECK (active IN (0,1)), claimed_at INTEGER, claim_turn TEXT, assignment_notice INTEGER, PRIMARY KEY (task, agent)
      ) STRICT;

      CREATE TABLE chunks (
        id TEXT PRIMARY KEY, task TEXT NOT NULL REFERENCES tasks(id), title TEXT NOT NULL, expected_paths TEXT NOT NULL,
        owner TEXT REFERENCES participants(id), submission TEXT REFERENCES submissions(id), decision TEXT REFERENCES decisions(id),
        claimed_at INTEGER,
        dismissed INTEGER NOT NULL DEFAULT 0 CHECK (dismissed IN (0, 1))
      ) STRICT;

      CREATE TABLE submissions (
        id TEXT PRIMARY KEY, task TEXT NOT NULL REFERENCES tasks(id), chunk TEXT REFERENCES chunks(id),
        author TEXT REFERENCES participants(id), text TEXT NOT NULL, declared TEXT NOT NULL,
        revision_id TEXT, tree TEXT, files TEXT NOT NULL, undeclared TEXT NOT NULL, overlaps TEXT NOT NULL,
        content_key TEXT NOT NULL,
        created_at INTEGER NOT NULL DEFAULT 0, turn_id TEXT, suggestions TEXT NOT NULL DEFAULT '[]',
        before_claim TEXT NOT NULL DEFAULT '[]', unknown_overlaps TEXT NOT NULL DEFAULT '[]',
        wait_for_agent INTEGER NOT NULL DEFAULT 0,
        CHECK ((revision_id IS NULL) = (tree IS NULL))
      ) STRICT;

      CREATE TABLE reviews (
        id TEXT PRIMARY KEY, task TEXT NOT NULL REFERENCES tasks(id), submission TEXT NOT NULL REFERENCES submissions(id),
        reviewer TEXT REFERENCES participants(id), state TEXT NOT NULL CHECK (state IN ('claimed','submitted','released')),
        criteria TEXT, checks_state TEXT, submitted_order INTEGER UNIQUE
      ) STRICT;

      CREATE TABLE findings (
        id TEXT PRIMARY KEY, task TEXT NOT NULL REFERENCES tasks(id), criterion TEXT NOT NULL, description TEXT NOT NULL,
        review TEXT NOT NULL REFERENCES reviews(id), author TEXT REFERENCES participants(id), evidence TEXT NOT NULL,
        child TEXT NOT NULL UNIQUE REFERENCES tasks(id),
        state TEXT NOT NULL CHECK (state IN ('open','resolved','dismissed'))
      ) STRICT;

      CREATE TABLE work_cards (
        kind TEXT NOT NULL, subject TEXT NOT NULL, payload TEXT NOT NULL, created_at INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (kind, subject)
      ) STRICT;

      CREATE TABLE disputes (
        decision TEXT PRIMARY KEY REFERENCES decisions(id),
        finding TEXT NOT NULL REFERENCES findings(id),
        thread TEXT NOT NULL UNIQUE REFERENCES threads(name),
        arbitrator TEXT REFERENCES participants(id)
      ) STRICT;

      CREATE TABLE dispute_parties (
        decision TEXT NOT NULL REFERENCES disputes(decision),
        agent TEXT REFERENCES participants(id),
        side TEXT NOT NULL CHECK (side IN ('challenge', 'finding')),
        UNIQUE (decision, agent)
      ) STRICT;

      CREATE TABLE review_offers (
        task TEXT NOT NULL REFERENCES tasks(id), agent TEXT NOT NULL REFERENCES participants(id), PRIMARY KEY (task, agent)
      ) STRICT;

      CREATE TABLE activity (
        version INTEGER PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN ('task', 'decision', 'inbox')),
        subject TEXT NOT NULL
      ) STRICT;
      CREATE INDEX activity_subject ON activity(kind, subject, version);

      CREATE TABLE acknowledgments (
        agent TEXT NOT NULL REFERENCES participants(id),
        kind TEXT NOT NULL,
        subject TEXT NOT NULL,
        version INTEGER NOT NULL REFERENCES activity(version),
        PRIMARY KEY (agent, kind, subject)
      ) STRICT;

      CREATE TABLE refused_writers (agent TEXT PRIMARY KEY REFERENCES participants(id)) STRICT;

      CREATE TRIGGER activity_inbox AFTER INSERT ON inbox BEGIN
        INSERT INTO activity (kind, subject) VALUES ('inbox', NEW.id);
      END;
      CREATE TRIGGER activity_task AFTER INSERT ON tasks BEGIN
        INSERT INTO activity (kind, subject) VALUES ('task', NEW.id);
      END;
      CREATE TRIGGER activity_task_update AFTER UPDATE ON tasks
      WHEN NEW.state <> OLD.state OR NEW.title <> OLD.title OR NEW.criteria <> OLD.criteria OR
        NEW.expected_paths <> OLD.expected_paths OR NEW.required_reviews IS NOT OLD.required_reviews OR
        (NEW.submission IS NOT OLD.submission AND
          (SELECT content_key FROM submissions WHERE id = NEW.submission) IS NOT
          (SELECT content_key FROM submissions WHERE id = OLD.submission))
      BEGIN
        INSERT INTO activity (kind, subject) VALUES ('task', NEW.id);
      END;
      CREATE TRIGGER activity_chunk_update AFTER UPDATE ON chunks
      WHEN NEW.submission IS NOT OLD.submission OR NEW.owner IS NOT OLD.owner
      BEGIN
        INSERT INTO activity (kind, subject) VALUES ('task', NEW.task);
      END;
      CREATE TRIGGER activity_decision AFTER INSERT ON decisions BEGIN
        INSERT INTO activity (kind, subject) VALUES ('decision', NEW.id);
      END;
      CREATE TRIGGER activity_decision_update AFTER UPDATE ON decisions
      WHEN NEW.state <> OLD.state OR NEW.body <> OLD.body OR NEW.escalated <> OLD.escalated OR NEW.reason IS NOT OLD.reason
      BEGIN
        INSERT INTO activity (kind, subject) VALUES ('decision', NEW.id);
      END;

      CREATE INDEX threads_by_member ON thread_members(participant_id, thread);

      CREATE TRIGGER close_removed_participant_dms AFTER UPDATE OF removed ON participants
        WHEN NEW.removed = 1 AND OLD.removed = 0
        BEGIN
        UPDATE threads SET closed = 1 WHERE dm = 1 AND name IN
          (SELECT thread FROM thread_members WHERE participant_id = NEW.id);
      END;

      CREATE UNIQUE INDEX active_turn ON turns(agent) WHERE outcome IS NULL AND discarded = 0;

      CREATE INDEX actions_by_turn ON turn_actions(turn);

      CREATE INDEX pending_inbox ON inbox(agent, id) WHERE pending IS NOT NULL;

      CREATE INDEX decision_inbox ON inbox(decision, kind);

      CREATE INDEX items_by_dispatch ON delivery_items(dispatch_id);

      CREATE INDEX items_by_turn ON delivery_items(turn);

      CREATE INDEX deliveries_by_item ON delivery_items(item);

      CREATE VIEW thread_audience AS
        SELECT 'general' AS thread, id AS agent FROM participants WHERE removed = 0
        UNION ALL
        SELECT m.thread, m.participant_id FROM thread_members m JOIN participants p ON p.id = m.participant_id
        WHERE p.removed = 0 AND m.thread <> 'general';

      CREATE VIEW message_audience AS
        SELECT a.agent, m.thread, m.number,
        t.dm OR a.agent IN (SELECT value FROM json_each(m.tagged)) AS direct,
        CASE WHEN m.needs_reply AND (json_array_length(m.tagged) = 0 OR
          a.agent IN (SELECT value FROM json_each(m.tagged))) THEN 'open' END AS obligation
        FROM messages m JOIN thread_audience a ON a.thread = m.thread JOIN threads t ON t.name = m.thread
        WHERE m.sender_id IS NOT a.agent;

      -- A co-raiser or arbitrator can join an existing dispute and needs its earlier posts.
      CREATE TRIGGER inbox_on_join AFTER INSERT ON thread_members BEGIN
        INSERT OR IGNORE INTO inbox (agent, kind, thread, number, direct, obligation)
        SELECT agent, 'message', thread, number, direct, obligation FROM message_audience
        WHERE thread = NEW.thread AND agent = NEW.participant_id ORDER BY number;
      END;

      CREATE TRIGGER inbox_on_add AFTER INSERT ON participants BEGIN
        INSERT OR IGNORE INTO inbox (agent, kind, thread, number, direct, obligation)
        SELECT agent, 'message', thread, number, direct, obligation FROM message_audience
        WHERE thread = 'general' AND agent = NEW.id ORDER BY number;
      END;

      CREATE VIEW current_inbox AS SELECT i.* FROM inbox i
        LEFT JOIN decisions d ON d.id = i.decision
        LEFT JOIN votes v ON v.decision = i.decision
        WHERE (i.thread IS NULL OR EXISTS (SELECT 1 FROM thread_audience a WHERE a.agent = i.agent AND a.thread = i.thread))
        AND (i.kind NOT IN ('decision.opened', 'decision.escalated') OR d.state = 'open')
        AND (i.kind NOT IN ('vote', 'vote.answered') OR v.state = 'open')
        AND (i.kind <> 'vote' OR i.obligation = 'open')
        AND (i.kind <> 'vote.answered' OR NOT EXISTS (SELECT 1 FROM inbox later WHERE later.kind = 'vote.answered'
          AND later.decision = i.decision AND later.voter = i.voter AND later.agent = i.agent AND later.id > i.id))
        AND (i.kind <> 'goal' OR NOT EXISTS (SELECT 1 FROM inbox later WHERE later.kind = 'goal'
          AND later.agent = i.agent AND later.id > i.id))
        AND (i.kind <> 'review.available' OR EXISTS (SELECT 1 FROM tasks t
          WHERE t.id = i.task AND t.state = 'in_review'))
        AND (i.pending IS NOT 'notice' OR i.obligation = 'open');

      CREATE TRIGGER end_thread_planning AFTER UPDATE OF closed ON threads WHEN NEW.closed AND NEW.planning
        BEGIN UPDATE threads SET planning = 0 WHERE name = NEW.name; END;

      CREATE TRIGGER immutable_message_update BEFORE UPDATE ON messages
        BEGIN SELECT RAISE(ABORT, 'Messages are immutable'); END;

      CREATE TRIGGER immutable_message_delete BEFORE DELETE ON messages
        BEGIN SELECT RAISE(ABORT, 'Messages are immutable'); END;

      CREATE TRIGGER immutable_message_replace BEFORE INSERT ON messages
        WHEN EXISTS (SELECT 1 FROM messages WHERE thread = NEW.thread AND number = NEW.number)
        BEGIN SELECT RAISE(ABORT, 'Messages are immutable'); END;

      CREATE TRIGGER inbox_on_post AFTER INSERT ON messages BEGIN
        INSERT OR IGNORE INTO inbox (agent, kind, thread, number, direct, obligation)
        SELECT agent, 'message', thread, number, direct, obligation FROM message_audience
        WHERE thread = NEW.thread AND number = NEW.number ORDER BY agent;
      END;

      CREATE INDEX tasks_by_parent ON tasks(parent);

      CREATE INDEX implementations_by_agent ON task_implementors(agent, active);

      CREATE INDEX chunks_by_task ON chunks(task);

      CREATE INDEX reviews_by_task ON reviews(task, submitted_order);

      CREATE INDEX findings_by_task ON findings(task, criterion);

      CREATE INDEX offers_by_task ON inbox(task, agent) WHERE kind = 'offer';

      CREATE VIEW open_claims AS
        SELECT 'task' AS kind, t.id, t.id AS task, i.agent FROM tasks t JOIN task_implementors i ON i.task = t.id
        WHERE i.active AND t.state NOT IN ('complete','dismissed')
        UNION ALL SELECT 'chunk', c.id, c.task, c.owner FROM chunks c JOIN tasks t ON t.id = c.task
        WHERE c.owner IS NOT NULL AND c.submission IS NULL AND NOT c.dismissed AND t.state NOT IN ('complete','dismissed')
        UNION ALL SELECT 'review', r.id, r.task, r.reviewer FROM reviews r WHERE r.state = 'claimed';

      CREATE INDEX submissions_by_revision ON submissions(revision_id);

      CREATE UNIQUE INDEX open_decision_approval ON inbox(decision, agent)
        WHERE kind = 'decision.approval' AND obligation = 'open';

      CREATE VIEW decision_approvers AS SELECT decision, agent FROM inbox
        WHERE kind = 'decision.approval' AND obligation = 'open';

      CREATE VIEW actionable_inbox AS SELECT * FROM current_inbox
        WHERE kind <> 'decision.approval' OR obligation = 'open';

      INSERT INTO threads (name, source) VALUES ('general', 'user');
      INSERT INTO goal (singleton, text, state) VALUES (1, '', 'active');
      INSERT INTO team_identity (singleton, user_name) VALUES (1, 'User');
    `,
  },
] as const;
