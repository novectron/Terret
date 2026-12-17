# Terminals

Choose a project or start a chat, then open **Terminal**. Check the folder in the title bar before running commands, especially after moving to a worktree.

- Choose **New shell** for another tab or **Split terminal** to view two panes.
- Press **Shift+Escape** to move keyboard focus out of the terminal. Close a shell with its tab's close button.
- Use **Active work** in the title bar to find running work. Select an entry to see the available actions.

The server runs the shells, so reloading the window can reconnect to them. Save your work before stopping the server or installing an update.

## Use an agent's CLI

Choose **Sign in** to start the [agent's login flow](agents.md). If the session menu offers **Open in CLI**, use it for native commands. Finish there before continuing the chat in Terret.

## Project scripts

1. Open **Project scripts** from the folder’s **…** menu or **Terminal → Scripts**.
2. Enter PowerShell commands for **Dev**, **Test** or **Build**. If the project has matching scripts in `package.json`, choose **Use suggestion** to fill a field. Review each command and choose **Save**.
3. Check the working folder, then choose a saved command from **Terminal → Scripts**. Worktrees share the saved commands and run them in their own folders.

Project scripts run with your Windows permissions. Terret saves commands on this PC. Keep secrets out of them.

Choosing a running script returns to its terminal. Close the tab to stop it. After it exits, select it again to rerun it. To remove a shortcut, clear its field and save.
