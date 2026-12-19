# Agents and sign-in

A harness connects Terret to a CLI installed on your PC. Open **Settings → Harnesses** to check status. If automatic detection fails, set **Binary path** to the installed executable. Use **Sign in** where available and finish in the CLI's terminal or browser. Return to **Harnesses** and choose **Check again**.

| Agent | What to check |
| --- | --- |
| Claude Code | Run `claude auth login`. |
| Codex | Run `codex login`. Complete Windows sandbox setup if prompted. |
| Antigravity | Run `agy acp --login`. If the status says **Ready**, send a prompt to confirm account access. |
| OpenCode 2 | Run `opencode auth login`, choose a provider and enable a chat model. |

## Update an installed CLI

Open **Settings → Updates**. Compare **Installed**, **Last tested** and **Latest available**. Older and newer versions can both work. Individual features such as team delivery may require support from the CLI.

1. Choose **Check** to refresh that agent. **Unknown** means Terret cannot confirm a release for this installation.
2. Choose **Update in CLI** to open the vendor's updater, or follow **Update instructions** when shown.
3. If work is active, review the affected conversations and team members. **Cancel** leaves the terminal closed. **Continue** opens the updater. Terret leaves the work running, but the updater may interrupt it.
4. Follow the terminal prompts. Terret reads the installed version again when the process exits. Follow any restart guidance for existing sessions.

For WinGet installations, Terret checks the matching CLI package. OpenCode runs `opencode upgrade` and uses its own installation method. For an npm install of OpenCode 2, Terret checks the official CLI release channel. Restart the OpenCode server to use an updated binary in existing sessions.

Terret checks Google's Windows CLI manifest for direct Antigravity installs and WinGet for WinGet installs. Direct installs offer `agy update` when the CLI supports it. For the CLI bundled with the Codex desktop app, follow the desktop update instructions.

Update custom ACP commands yourself. [Updating Terret](updates.md) leaves your CLIs unchanged.

## Add a custom ACP agent

1. Install the agent. Find its command for ACP over standard input and output.
2. In **Settings → Harnesses → Custom ACP agents**, choose **Add ACP agent…**. Enter a display name and the command or full path to its `.exe`.
3. Put each argument on its own row. For a command like `example-agent serve --acp`, enter `example-agent` as the executable and add `serve` and `--acp` on separate rows. Spaces inside a row are preserved.
4. Enter only non-secret environment values. Terret saves them in settings. **Test connection** launches the command, so check it first. Turn on **Enabled**, then **Save**.

If the agent advertises terminal sign-in, choose **Sign in** and follow the prompts in Terret’s terminal. Otherwise, sign in through the agent’s own CLI. Choose **Edit…** to disable an agent temporarily. Removing the entry leaves saved chats readable. Disable it if you plan to resume them.

## Working with ACP agents

The chat menu offers **Fork** for agents that can fork and resume a conversation. It copies the whole chat. Open context usage to see the session cost in the units the agent reports.

In Antigravity, choose **Steer** to add instructions during a reply. The transcript shows subagent calls that the CLI reports over ACP.
