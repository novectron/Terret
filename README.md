# Terret

Terret is a Windows desktop app for running coding agents side by side. Use Claude Code, Codex, OpenCode, Antigravity or a custom Agent Client Protocol (ACP) agent with your existing accounts.

Start a conversation in a project folder, give an agent a separate Git worktree, or bring Claude Code, Codex and OpenCode together in an [agent team](docs/user/teams.md). Review changes, run project scripts and open GitHub pull requests from the same workspace. By default, [work continues in the background](docs/user/settings.md#closing-the-window) when you close the window.

Terret started as an experiment with agent teams. I wanted to use Claude Code and Codex on the same project, but I didn't want to switch back and forth between them or use them one at a time. So I figured, why not use both at the same time? Let them talk to each other, share the work and decide things together without a separate orchestrator. To make that practical, I needed one place to run agents from different CLIs, and the app grew from there. It's a personal project that I build and maintain on my own.

[User guide](docs/user/README.md) · [Changelog](CHANGELOG.md)

## Install

For now, build Terret from source on Windows x64. You'll need Git, Node.js 24 with npm and at least one supported command-line interface (CLI). To create GitHub pull requests, also [set up the GitHub CLI](docs/user/changes.md#create-a-github-pull-request).

| Agent | What Terret needs |
| --- | --- |
| Claude Code | `claude` with an active login. Tested from 2.1.332. |
| Codex | `codex` with app-server support and a login. Tested from 0.172.0. |
| Antigravity | `agy` 1.5.1 or later with `acp --login` support and an eligible account. |
| OpenCode | `opencode` 2.x with an enabled chat model. |
| Other ACP agents | A local command that speaks Agent Client Protocol over standard input and output. |

### Build from source

In PowerShell, clone the repository, build Terret and start the app.

```powershell
git clone https://github.com/novectron/Terret.git
Set-Location Terret
npm ci
npm run build
npm run start -w @terret/client
```

Follow [Agents and sign-in](docs/user/agents.md) to connect your CLI. Choose a folder you trust and [start your first session](docs/user/sessions.md).

To start Terret again, run `npm run start -w @terret/client` from the repository root.

## Documentation

- **Using Terret** — [User guides](docs/user/README.md) · [Updates](docs/user/updates.md) · [Backups and recovery](docs/user/data.md)
- **Contributing** — [Development setup](CONTRIBUTING.md) · [Architecture](docs/development/architecture.md) · [UI guidelines](docs/ui-guidelines.md)
- **Maintaining Terret** — [Release process for maintainers](docs/development/releases.md) · [Windows installer checklist](docs/development/installer-testing.md)
- **Project policies** — [Security and private reporting](SECURITY.md) · [Trademarks](TRADEMARK.md) · [Third-party notices](THIRD-PARTY-NOTICES.txt)

## License

Copyright © 2026 The Terret Authors. Terret is licensed under the [Apache License 2.0](LICENSE).
