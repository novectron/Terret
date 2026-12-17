# Agents and sign-in

A harness connects Terret to a CLI installed on your PC. Open **Settings → Harnesses** to check status. If automatic detection fails, set **Binary path** to the installed executable. Use **Sign in** where available and finish in the CLI's terminal or browser. Return to **Harnesses** and choose **Check again**.

| Agent | What to check |
| --- | --- |
| Claude Code | Run `claude auth login`. |
| Codex | Run `codex login`. Complete Windows sandbox setup if prompted. |
| Antigravity | Run `agy acp --login`. If the status says **Ready**, send a prompt to confirm account access. |
| OpenCode 2 | Run `opencode auth login`, choose a provider and enable a chat model. |

## Update an installed CLI

Check the installed version and the version last tested with Terret in **Settings → Harnesses**. A newer version can still run. A version below the supported minimum needs an upgrade.

1. Finish any active work for that agent. Find its **Updates** row.
2. If **Check for updates** is available, use it to refresh the version check. Other CLIs check for updates when you run their updater.
3. Choose **Update in terminal** and follow the prompts. For OpenCode this runs `opencode upgrade`. If you see **Update instructions**, follow the vendor's steps instead.
4. Return to **Harnesses** and choose **Check again** to verify the installed version.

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
