# Sessions and projects

A project is a folder. A session pairs a conversation with an agent and a working folder.

1. Choose **New chat** and select a folder. Hover over a folder under **Projects** to start a chat or team there, find chats from your CLIs or pin it to the top. For a question unrelated to a project, use the **+** next to **Chats**. Terret gives it a folder of its own.
2. Select an agent and model, check the working folder and [permissions](permissions.md), then send a prompt. The sidebar shows which sessions are working or waiting for you.
3. Use **Search** to find a chat. From the session title menu, rename it, export the conversation or archive it. Choose **Archive → Restore** to bring it back.

## Browse files

Choose a trusted project or open a session, then select **Files** in the panel. Expand folders with the arrow keys or filter by part of a path. The list follows the active working folder, including worktrees. Git projects include tracked and non-ignored untracked files. Large listings are limited. Choose **Refresh files** to pick up changes made elsewhere.

Select a file to preview it. Use **Open in editor** to edit it outside Terret or **Back to files** to return to the list.

## Export a conversation

Use **Export conversation** in a solo chat’s title menu. Choose Markdown or HTML, or plain text when available. HTML includes printable formatting and placeholders for attachments. It works offline. **Copy HTML** copies the markup. **Save file** requires a new filename. Review messages, activity and file paths before sharing the export.

## Continue earlier work

Enable CLI history in **Settings → General** to see conversations for your folders. Open a conversation to load its messages. Claude Code, Codex and OpenCode support importing native history. ACP agents can resume a Terret chat only if they support loading or resuming that session.

Where available, **Fork** starts another conversation from the current one. Both may still edit the same files. Use a [worktree](worktrees.md) for independent edits. **Compact** summarizes a long conversation to free context.

## Search messages

Press **Ctrl+K** and enter part of a prompt, reply or plan. **Messages** shows the latest match in each saved chat. Choose one to jump there, then use **Enter** or **Shift+Enter** to move between matches. Choose **Archived** to search archived chats or **All folders** to clear a project filter. The first search builds a local index of visible message text.

## Usage

Open **Usage** in the sidebar to see tokens, reported costs and limits for every agent. Choose an agent or a period, then group the breakdown by project, chat, day or agent. Select a row to see its counters, and each turn if it’s a chat. **Usage history** in a chat’s Details opens that chat here.

Terret counts completed turns even when an agent reports no usage. Token and cost totals include only the readings agents provide. **Not reported** means the agent supplied no reading.

When an agent reaches a usage limit, the chat shows the reset date and time if the CLI provides one. You can keep queuing messages. To decide when they go out, turn off **Resume automatically when the usage limit resets** in the chat menu. Once the limit resets, choose **Resume** above the message box.

## OpenCode activity

Open a subagent call in the transcript to read its conversation. If OpenCode reports a task list, Terret shows the steps and their progress. **Active work** lists running shells for the chat.

The context indicator shows the last model call’s limit and the reported session cost. **Usage** shows the cost OpenCode reports for each turn, which can be zero on a subscription.
