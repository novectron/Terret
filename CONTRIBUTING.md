# Contributing to Terret

Bug fixes are welcome. [Report a bug](https://github.com/novectron/Terret/issues) with reproduction steps, the affected versions and the result you expected. [Report vulnerabilities privately](SECURITY.md). Please [discuss new features](https://github.com/novectron/Terret/discussions) and get agreement before starting work, including on new built-in agents.

Read the [architecture overview](docs/development/architecture.md) to locate the code for your change. For desktop changes, follow the [UI guidelines](docs/ui-guidelines.md).

## Set up on Windows x64

Install Git and Node.js 24 with npm. Clone the repository and run `npm ci` from the root. The default test suite runs without agent accounts. To try a real conversation, [connect a CLI](docs/user/agents.md).

Run `npm run dev` to build the server and start Electron with renderer hot reload. After server changes, quit from the tray and restart the command. Set `$env:TERRET_DATA_DIR` to a separate folder before launching to isolate conversations. This still uses your CLI accounts and project files.

## Check a change

| Command | Purpose |
| --- | --- |
| `npm run typecheck` | Check the packages and apps in the root script. |
| `npm test -- packages/harness-acp/test/session.test.ts` | Run one Vitest file. |
| `npm test` | Run the suite with real Git and SQLite operations. The Electron renderer test needs a desktop session. |
| `npm run build` | Bundle the server, workers and desktop client. |

## Dependency and protocol updates

Dependabot checks npm and GitHub Actions weekly with a seven-day cooldown for version updates. When bundled dependencies change, run `npm run build`, then `node scripts/third-party-notices.mjs`. Review and commit the refreshed [third-party notices](THIRD-PARTY-NOTICES.txt). Run `node scripts/third-party-notices.mjs --check` to reproduce the CI check. Maintainers can follow the [Windows release process](docs/development/releases.md) to verify a packaged build.

Use the Codex CLI recorded in `packages/harness-codex/src/generated/VERSION` for `npm run generate -w @terret/harness-codex`. The generator checks the version, prepares the CLI output in a temporary folder and verifies the consolidated types against the originals before replacing the generated directory. An end-user CLI upgrade leaves the generator version and tested version unchanged.

Record the last CLI release you verified in the adapter's `testedVersion`. This is informational. Check actual feature support at the point of use. If only a version can identify an incompatibility, keep that check in the adapter and explain the missing feature. Test solo and team readiness separately.

Test installation detection and maintenance with fake commands. Keep installation and prerequisite help in `setup`. Use an optional `updates` provider to inspect the configured CLI locally without signing in or starting a session. Return a release source only for a recognized distribution and channel. A vendor command can be available even when the latest version is unknown.

## Live tests

Live tests are opt-in. They can use account quota and change files. `npm test` never runs them; use `npm run test:live -- <file>` with the suite's switch set. Run one test file at a time in a disposable project. See [Live CLI tests](docs/development/live-tests.md) for the PowerShell example, agent prerequisites and environment variables.

## Add an agent

**ACP over stdio.** Try [adding a custom ACP agent](docs/user/agents.md#add-a-custom-acp-agent) first. A command and arguments can be enough. For built-in probes or command mapping, follow `packages/harness-acp/src/antigravity` and reuse the connection and session code.

**Native protocol.** Implement `Harness` and `HarnessSession` from `packages/harness-api` in a workspace under `packages/`. Follow `harness-opencode` for startup, discovery, events, approvals, cancellation and cleanup. Keep login in the CLI. Declare supported capabilities so shared code can use `describeHarness` without comparing IDs.

Register built-ins in `apps/server/src/main.ts`. For new packages update server dependencies, the lockfile and root typecheck script. Optionally add branding in `apps/client/src/renderer/harness-presentation.ts`. Test with a fake process, including a missing CLI, failed startup and interrupted turns.

## Pull requests

Keep each PR focused. Link the issue, explain the change and add a regression test for a fix. Follow the [UI guidelines](docs/ui-guidelines.md) and include redacted before and after views in both themes for visual changes.

AI assistance is welcome. Run typecheck and the tests yourself. Confirm this in the PR and list results and any skipped checks.

## Contribution terms

Section 5 of the [Apache License 2.0](LICENSE) applies to contributions. You license them under Apache-2.0. No contributor license agreement (CLA) is required.
