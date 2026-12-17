# Live CLI tests

Use live tests to check Terret against a real CLI. For normal development, follow the [default checks](../../CONTRIBUTING.md#check-a-change).

## Before you start

- Use a disposable Windows environment or test project. Sign in through the [CLI](../user/agents.md). Model calls can spend account quota and tools can change files.
- Use a fresh PowerShell session at the repository root after `npm ci`. Run one file at a time. Close the shell or clear the switches before running the full suite.
- Keep local reports private. Remove account details, paths, credentials and conversation content before sharing diagnostics.

## Run a smoke test

This example uses an installed and signed-in Codex CLI. Complete its Windows sandbox setup if prompted.

```powershell
$env:TERRET_LIVE = "1"
try {
    npm run test:live -- packages/harness-codex/test/live.test.ts
} finally {
    Remove-Item Env:TERRET_LIVE
}
```

`npm test` leaves out files named `live.test.ts` or `*.live.test.ts`, even with a switch set. Name new live tests that way. Check the passed, failed and skipped counts. Some cases skip if the profile has no provider or the requested model is unavailable.

## Choose a suite

Set each switch to `1` unless the table specifies a different value. Start with the suite switch and add only the options you need.

| Switch | What it runs |
| --- | --- |
| `TERRET_LIVE` | Claude Code, Codex and shared server tests in the selected file. |
| `TERRET_LIVE_OPENCODE` | The native OpenCode session test. |
| `TERRET_LIVE_ACP` | OpenCode over ACP. |
| `TERRET_LIVE_ANTIGRAVITY` | The Antigravity adapter test. |
| `TERRET_LIVE_RPC` | Antigravity or OpenCode sessions through the server. |
| `TERRET_LIVE_OPENCODE_PARITY` | OpenCode plans, child sessions and usage through the server. |
| `TERRET_LIVE_DELEGATION` | Delegation tool discovery. Set `TERRET_DATA_DIR` to an existing scratch directory. |

## Configure a run

| Option | Effect |
| --- | --- |
| `TERRET_LIVE_VERBOSE` | Any nonempty value enables detailed Claude Code and Codex smoke test logs. |
| `TERRET_LIVE_OPENCODE_PROFILE` | Use the installed OpenCode profile in the native or ACP test. These tests look for a standard OpenAI Luna model. |
| `TERRET_LIVE_OPENCODE_SHELL` | Run the shell scenario in the parity test and exit before the child-session and usage checks. |
| `TERRET_LIVE_DELEGATION_TURNS` | Allow model calls in the delegation test. |
| `TERRET_LIVE_TEAM_SIZE` | Use `1`, `2` (default) or `3` agents in the team calls test. |
| `TERRET_LIVE_TEAM_SCENARIO` | Choose `simple`, `multi` or `plan`. By default the test runs both `simple` and `multi`. |
| `TERRET_LIVE_TEAM_CALLS_OUT` | Set the path for the team test’s JSON Lines report. Each run appends to the file. |
