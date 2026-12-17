# Data folder and backups

The installer puts `app` and `data` side by side, normally under `%LOCALAPPDATA%\Terret`. A source checkout uses `data` at the repository root. Set `TERRET_DATA_DIR` before starting Terret to select another data folder. Pointing to an empty folder starts a separate profile.

- `state.sqlite3` holds sessions, drafts, queues and settings. `teams` contains separate team databases.
- `attachments`, `worktrees`, `profile`, `logs` and `backups` contain local files. Keep the whole folder private.

## Before an upgrade

Terret backs up the store, team databases and attachments before migration. For an independent copy, finish work, choose **Quit Terret** from the tray and copy the entire data folder to private storage. Back up project files and CLI history separately.

## Restore

Choose **Settings → Server → Backups** or **Restore backup…** on the startup failure screen. Choose a completed backup from before the problem. Restoring replaces the databases and attachments. Later conversations and drafts will no longer appear. Worktree files, Git checkpoint references and CLI home folders stay in place. Check the working folder before continuing a restored conversation.

## Uninstall Terret

Windows uninstall keeps data by default. **Also delete my Terret data** removes the displayed data folder, which can include uncommitted work. Check the path and save what you need first.
