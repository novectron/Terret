# Updates

For a [source build](../../README.md#build-from-source), update your checkout and rerun `npm ci` and `npm run build` before starting Terret again.

## Installed builds

Open **Settings → General → Updates**. With a configured release feed, Terret checks every six hours. Choose **Check for updates** to check now.

1. Read the release notes and choose **Download update**. You can continue working while the installer downloads. Choose **Cancel** to stop the download. If the download stops receiving data for a minute, Terret ends it so you can try again.
2. Save terminal work and finish active turns. Choose **Restart and install**.
3. If Terret lists running agents, teams or terminals, choose **Cancel** to keep working. **Stop work and install** ends the listed work.

Terret checks the installer against the release's SHA-512 digest. Builds are unsigned. See [Security](../../SECURITY.md) for what that means. To update an agent separately, follow [Update an installed CLI](agents.md#update-an-installed-cli).

## Manual upgrade and rollback

**Upgrade.** Run the new installer in the same installation folder. If setup finds Terret running, choose **Quit Terret** in the tray and click **Retry**. Setup replaces `app\` and keeps `data\`.

**Rollback.** Run the older installer. If it refuses the database, check the version shown and choose **Restore backup…** to select a pre-upgrade backup. [Check what gets restored](data.md#restore) first.
