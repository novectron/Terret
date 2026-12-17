# Architecture

Terret is a Windows Electron client and a local Node.js server. Workspaces export TypeScript source. Electron Vite bundles the desktop app and esbuild bundles the server, terminal worker and CLI lifetime worker.

## From launch to first reply

1. Electron main in `apps/client/src/main` resolves the data directory. It checks `terret-server.json` for an existing server and verifies its identity, version and data directory. If it needs a server, it launches a detached process. Packaged builds run the server with Electron's Node runtime.
2. The React renderer uses the preload bridge for desktop operations and `packages/client-sdk` for WebSocket JSON-RPC. The first request is `hello` with the discovery token. The server listens on loopback. Keep discovery files private.
3. `packages/protocol` defines methods, results and events with Zod. Follow a request from `methods.ts` through `apps/server/src/connection.ts` and `router.ts` to the owning service.
4. The server resolves a session's harness, queues input and starts or resumes the CLI conversation. Adapter events carry text deltas, tool activity, approval requests and completion back through the session service. The renderer combines saved history with live updates.

## Adapter boundary

`packages/harness-api` defines `Harness` and `HarnessSession`. `apps/server/src/main.ts` registers built-ins. `harness-registry.ts` manages the active set, including custom ACP definitions from settings.

| Package under `packages/` | Connection |
| --- | --- |
| `harness-claude` | Agent SDK using the installed Claude Code executable |
| `harness-codex` | Codex app server with generated protocol types |
| `harness-opencode` | Local OpenCode 2 server and API client |
| `harness-acp` | ACP over stdio, with Antigravity-specific probes and command mapping |

`Harness` groups optional providers such as history, configuration and agent files. `HarnessSession` supplies live operations and reports whether a dispatch is still pending. Adapters own native instruction delivery and echo timing.

`describeHarness` derives controls from providers and declared features. The renderer's `effectiveCapabilities` applies catalog and session availability. Use the registry's `customAgent` field to identify user-defined agents. The CLI owns authentication. See [adding an agent](../../CONTRIBUTING.md#add-an-agent).

### CLI maintenance

Adapters describe installation and prerequisites through `setup`. Their optional `updates` providers inspect local installations and identify vendor commands, instructions and release sources. The server's `UpdateCenter` schedules enabled checks, shares concurrent lookups and caches confirmed results for an hour. The adapter's `testedVersion` provides context. Feature checks such as team delivery support stay separate from solo readiness.

Settings and the tray combine the server's snapshot and events with the desktop updater state. Before a CLI update, `updates.preflight` identifies the installation and lists affected sessions and team members. The server resolves the command again just before launch and requires confirmation of any new work. Update terminal exit and external installation changes trigger a local version check. The server owns terminal exit handling so reattaching a tab never starts another sign-in check. Only the desktop installer can request that Terret stop work for an update.

## Session flow

`SessionCore` connects the services used by session routes. `session-entry.ts` groups live state and records what the CLI received at launch. `SessionLifecycle` shares launch and workspace confirmation across new and resumed conversations.

`session-input.ts` checks admission for sends, steering, compaction and interruption. `TurnQueue` records inputs and dispatches queued turns. The store defines lane priority and keeps the delivery origin with each input. Adapters report receipts so the server can settle work across restarts.

In the renderer, `state/workspace.ts` assembles actions for catalogs, navigation and launch. Composer drafts live in `draftStore`. Use the shared `useAction` hook for pending state and action errors.

## State and background work

`packages/store` uses Node SQLite for `state.sqlite3`. Session metadata, transcript items, drafts and queue records survive a renderer reload. Native conversation identifiers link back to the CLI. Server restart recovery handles interrupted turns separately from reconnecting a window. The last-window policy determines whether the server stays available for scheduled work.

At startup and before restore, `packages/store` checks the ordered migration IDs and names, the schema produced by that history and the persisted formats of the main and team databases. `lastOpenedVersion` identifies the writer. An absent or unknown writer still requires compatibility checks. Keep both migration histories append-only. Represent incompatible JSON changes with a migration or an explicit format change. SQLite `user_version` zero denotes the original format in each database.

The server owns the data folder lock for its lifetime. Upgrade, restore and desktop deletion share a shorter backup lock. Electron main handles confirmation and runs backup scans and file operations in a worker. Restore validates the selected snapshot before stopping the server and repeats validation under the locks. Recovery markers protect the original upgrade and safety copies until recovery completes. Normal cleanup retains the three newest completed backups.

`packages/git` handles worktrees, diffs, commits, remote synchronization and GitHub pull requests. `apps/server/src/git-routes.ts` checks whether a session can change the checkout before calling the Git package. `packages/platform` provides OS helpers. The terminal worker hosts `node-pty` shells and the renderer displays them with xterm.js. If the worker cannot start, opening the terminal fails and the user can retry.

On Windows, the detached CLI lifetime worker (`cli-worker.mjs`) tracks the agent processes the server launches. If the server exits, the IPC connection closes and the worker stops the remaining CLI process trees. Terminal workers stay separate so shells can survive a server restart.

## Build outputs

The [notices script](../../scripts/third-party-notices.mjs) reads esbuild metadata for the server and workers, Vite module lists for the Electron processes and the source map for the embedded Mermaid script. It also includes production dependencies, Electron and native terminal resources. Chromium notices ship separately in `LICENSES.chromium.html`. See the [release process](releases.md) for packaging and verification.

## Teams

`apps/server/src/fabric` connects member sessions, tool calls and task worktrees to `packages/acf-core`. The server reads membership from the team repository. The launch snapshot determines which integrations are active until restart. The core keeps a SQLite database per team for messages, tasks and decisions. Read-only queries bypass the write transaction. `packages/acf-agent` handles agent-facing notes and references. Team participation requires native instructions and delivery receipts. Solo delegation uses linked sessions and the server's delegation service.
