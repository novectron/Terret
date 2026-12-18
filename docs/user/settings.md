# Settings

Open **Settings** from the sidebar. To repeat first-run setup, choose **General → Run setup again**.

| Section | What to change |
| --- | --- |
| General | Set your display name and choose a [theme](#themes), light or dark mode, density, fonts and accent. The first accent is the theme’s own color. Enable **Harness colors** to distinguish chats by agent. Manage CLI history and check [updates](updates.md). |
| Harnesses | Check [sign-in](agents.md) and [CLI updates](agents.md#update-an-installed-cli), set executable paths and arguments, add ACP agents or manage integrations. |
| Defaults | Choose starting settings for new sessions. Check the model and permissions in the composer before sending. |
| Notifications | Turn on **Notify me** for work that finishes or needs attention in another chat. |
| Shortcuts | Select a binding and press a replacement combination. Use **Reset** to undo an override. |
| Server | Set background behavior and archived snapshot retention, inspect diagnostics or [restore a backup](data.md). |

**Open CLI settings** appears for agents with native settings support. Review the scope before saving. A change to the CLI's user configuration can affect sessions outside Terret.

## Cross-chat access

Choose **Cross-chat access** during setup or in **Harnesses → Terret integrations**. Type `@` in a solo chat to attach a saved chat. Sending the mention lets the receiving provider look up messages, including later replies. Rewinding that mention removes its grant. Text the provider already received can remain in the chat.

- **Referenced chats only** is the default. Choose unarchived chats in the same project, or other folderless chats from a folderless chat.
- **Current project** also allows discovery across its worktrees. Folderless chats still require mentions.
- **All chats** includes archived and folderless chats across projects.
- **Off** blocks lookups immediately.

Each delegated chat has its own references. Lookups use saved messages and exclude team conversations.

## Continue with another agent

Choose **Continue with another agent** from a project chat’s menu or a usage-limit notice. Check the folder and agent, edit the prompt and choose whether to pause upcoming scheduled runs. Unpaused tasks can still edit the same files. Cancel leaves the source unchanged.

Sending keeps an exhausted chat paused after its limit resets. Its waiting messages stay there until you resume it. The new agent works in the same folder with its own permissions.

## MCP servers

Open **Settings → MCP servers** and choose user settings or an added project. Select **Add server** under a destination, enter an endpoint or command and choose additional compatible agents. Review the scope and target file before saving. Changes to project files may be shared through Git.

Each destination keeps its own entry. Refresh after an external edit. Retry only failed destinations. If a custom ACP agent reads a JSON file with a top-level `mcpServers` object, choose that file in its agent editor. Removing the selection leaves the file intact.

## Terret Review

Select changes in **Changes** and choose **Review**. Use **Terret Review** for a fresh reviewer or **Native Review** when available. Inspect the file list, omissions, access scope and permissions. When write access is possible, confirm before proceeding.

Open Changes to inspect the report. **Incomplete** means no complete report arrived. An empty submitted report shows **No findings** for the reviewed files. Accept findings and choose **Send to agent** to prepare an editable draft. Remove any unwanted findings before sending. Reported fixes are the agent’s assessment. Mark a finding handled after checking it yourself.

## Themes

Under **General → Appearance**, pick a theme or choose **New theme…** to start from a copy of the one in use. The window previews your changes while you edit the light and dark colors. A theme can be saved once all its text is easy to read.

To share a custom theme, select it, choose **Copy as JSON** and send the text. The other person pastes it under **Import…**.

## Keyboard navigation and contrast

Press **F6** to move between the sidebar, transcript, composer and panel. **Shift+F6** moves back. Hidden panes are skipped. Change these keys in **Shortcuts**.

Windows contrast themes use system colors for controls, focus, selections and status. In a diff, a solid edge marks added lines and a dashed edge marks removed lines.

When a confirmation opens, choose **Cancel** or press **Esc** to keep your work.

## Closing the window

Under **Server → When the last window closes**, choose to keep running (the default), stop when idle or stop. Click the tray icon to reopen the window. **Quit Terret** ends running work. Check **Active work** in the title bar before quitting.
