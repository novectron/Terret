# Data folder and backups

The installer puts `app` and `data` side by side, normally under `%LOCALAPPDATA%\Terret`. A source checkout uses `data` at the repository root. Set `TERRET_DATA_DIR` before starting Terret to select another data folder. Pointing to an empty folder starts a separate profile.

- `state.sqlite3` holds sessions, drafts, queues and settings. `teams` contains separate team databases.
- `attachments`, `worktrees`, `profile`, `logs` and `backups` contain local files. Keep the whole folder private.

## Before an upgrade

You can skip releases. Before changing the store, Terret checks its migration history, the saved data format and every team database. You can also open data saved by a newer release if its format is compatible. If the checks fail, use a compatible build or restore a compatible backup.

Terret backs up the store, team databases and attachments before migration. For an independent copy, finish work, choose **Quit Terret** from the tray and copy the entire data folder to private storage. Back up project files and CLI history separately.

## Manage backups

Open **Settings → Server → Backups → Manage backups…**. Terret keeps the three newest completed backups across versions. If an upgrade or restore is interrupted, it also keeps any older backup needed to recover. Files in `damaged-*` folders are for manual recovery and stay in place. Choose **Open backups folder** to find them.

A backup can contain conversations and attachments you later deleted. **Delete backup** permanently removes the selected copy after confirmation. It leaves your current data alone. Terret protects backups needed for recovery.

## Restore

Choose **Restore** beside a compatible backup in Settings, or choose **Restore backup…** on the startup failure screen. Look for a copy made before the problem. Terret checks the backup again before stopping work and saves the current state before replacing it. Restoring replaces the databases and attachments. Later conversations and drafts will no longer appear. Worktree files, Git checkpoint references and CLI home folders stay in place. Check the working folder before continuing a restored conversation.

## Uninstall Terret

Windows uninstall keeps data by default. **Also delete my Terret data** removes the displayed data folder, which can include uncommitted work. Check the path and save what you need first.
