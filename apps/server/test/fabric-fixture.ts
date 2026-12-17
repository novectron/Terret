import { prepareTeamJoin, insertTeamMember, activateTeamMember } from "../src/session-team.ts";
import { disposeSessions } from "../src/session-lifecycle.ts";
import * as sessionOpsProjects from "../src/projects.ts";
import * as sessionOpsCreation from "../src/session-create.ts";
import * as sessionOpsTranscript from "../src/session-transcript.ts";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolServer } from "@terret/harness-api";
import { ClaudeHarness } from "../../../packages/harness-claude/src/harness.ts";
import { CodexHarness } from "../../../packages/harness-codex/src/harness.ts";
import { defaultSettings, type NotificationOf, type SessionEvent, type UserInput } from "@terret/protocol";
import { Repos, Store } from "@terret/store";
import { onTestFinished, vi } from "vitest";
import { assistant, fakeQueryFactory, result } from "../../../packages/harness-claude/test/fake-query.ts";
import { FakeCodex } from "../../../packages/harness-codex/test/fake-codex.ts";
import { silentLogger } from "../src/log.ts";
import { SessionCore } from "../src/session-core.ts";
import { TERRET_SERVER_NAME, type TerretToolServers } from "../src/session-mcp.ts";

export const text = (value: string): UserInput => [{ type: "text", text: value }];
export const draft = { mode: "ask", model: null, effort: null, planMode: false } as const;

/** Join a synthetic roster in tests that exercise membership without creating a team over RPC. */
export async function joinMember(sessions: SessionCore, sessionId: string, teamId: string) {
  await prepareTeamJoin(sessions, sessionId);
  sessions.repos.transaction(() => insertTeamMember(sessions, sessionId, teamId, "Mira"));
  await activateTeamMember(sessions, sessionId);
}

export function provider() {
  let generation = 0;
  const forSession = vi.fn((_id: string, harness: string): ToolServer[] => {
    const name = TERRET_SERVER_NAME;
    const token = `test-secret-${++generation}`;
    return harness === "claude" ? [{ kind: "sdk", name, instance: { generation } }]
      : [{ kind: "http", name, url: "http://localhost/terret", tokenEnvVar: "TERRET_TOKEN", token }];
  });
  return { forSession };
}

export function folder() {
  const path = realpathSync.native(mkdtempSync(join(tmpdir(), "mgr-queue-")));
  onTestFinished(() => rmSync(path, { recursive: true, force: true, maxRetries: 3 }));
  return path;
}

export function setup(cwd = folder(), db = ":memory:", integrationsEnabled = () => true, toolServers: TerretToolServers = provider()) {
  const store = Store.open(db);
  const repos = new Repos(store);
  const sdk = fakeQueryFactory();
  const rpc = new FakeCodex();
  const ctx = { log: () => {} };
  const claude = new ClaudeHarness(ctx, { executable: process.execPath, query: params => sdk.factory(params), forkSession: sdk.forkSession,
    getSessionInfo: sdk.getSessionInfo, getSessionMessages: sdk.getSessionMessages, deleteSession: sdk.deleteSession });
  const codex = new CodexHarness(ctx, { connector: rpc.connector });
  for (const harness of [claude, codex]) vi.spyOn(harness, "probe").mockResolvedValue({
    installed: true, version: harness.id === "claude" ? "2.1.332" : "0.172.0", team: { capable: true },
    path: null, auth: { state: "unknown", account: null, detail: null }, error: null,
  });
  const createClaude = vi.spyOn(claude, "createSession");
  const events: SessionEvent[] = [];
  const pages: NotificationOf<"session.page">[] = [];
  const finished: NotificationOf<"session.turnFinished">[] = [];
  const sessions = new SessionCore({
    repos, harnesses: [claude, codex], log: silentLogger, worktreesDir: cwd, teamsDir: join(cwd, "teams"), chatsDir: join(cwd, "chats"), integrationSettings: () => ({ ...defaultSettings().integrations, enabled: integrationsEnabled() }), toolServers,
    checkpointRetentionDays: () => defaultSettings().checkpoints.retentionDays,
    notifyAll: (method, params) => {
      if (method === "session.turnFinished") finished.push(params as NotificationOf<"session.turnFinished">);
    },
    onActivity: () => {},
    notifyClient: (_client, method, params) => {
      if (method === "session.page") pages.push(params as NotificationOf<"session.page">);
      if (method === "session.event" && "event" in params) events.push(params.event);
    },
  });
  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    await disposeSessions(sessions);
    store.close();
  }
  onTestFinished(close);
  const project = sessionOpsProjects.addProject(sessions, cwd);
  if (!repos.teams.getTeam("team")) repos.teams.insertTeam({ id: "team", projectId: project.id, name: "Test", createdAt: 1 });
  async function member(harness = "claude", input?: UserInput) {
    const { id } = await sessionOpsCreation.create(sessions, project.id, harness, draft, { input, workspace: "local", member: { teamId: "team", displayName: "Mira" } });
    sessionOpsTranscript.subscribe(sessions, "test", id);
    return id;
  }
  const queue = sessions.turnQueue;
  function deliver(id: string, value: string, sender?: string, mode?: "steer") {
    return queue.enqueue(id, { origin: "fabric", input: text(value), sender, mode });
  }
  function finish(uuid: string) {
    sdk.last().emit(assistant("reply", [], { user_message_uuid: uuid }), result());
  }
  return { store, sessions, repos, sdk, rpc, claude, codex, member, project, createClaude, events, pages, finished, queue, deliver, finish, close };
}
