# Windows installer checklist

Use a disposable Windows x64 environment and test data you can discard. Keep the release candidate separate from local test builds. Record the versions, the checks performed and any failures for the [release](releases.md).

## Test the release candidate

- [ ] Install the candidate as a regular Windows user. Open Terret from Start and check that the installation folder contains `app\` and `data\` after first launch.
- [ ] Open a test project and a terminal. Verify that the shell starts in the selected project folder.
- [ ] On a separate installation of the previous release, create a draft and save a setting. Run the candidate installer and confirm the existing install location, draft and setting survive the upgrade.
- [ ] Repeat with a non-adjacent older build and skip the intervening release. Keep a draft, a setting, a team message and an attachment. Verify them after direct upgrade and a second launch. Confirm that only one pre-upgrade snapshot was created.
- [ ] In **Settings → Server → Backups**, verify retention across versions, cancel a deletion, then delete a disposable copy. Confirm that recovery copies are protected and incompatible snapshots cannot be restored.
- [ ] Test [rollback](../user/updates.md#manual-upgrade-and-rollback). If the older build refuses the database, check the reported version and [restore the pre-upgrade backup](../user/data.md#restore).

## Exercise the updater locally

Use this check when changing update delivery or migrations. Start with the [development prerequisites](../../CONTRIBUTING.md#set-up-on-windows-x64) and installed dependencies. The builder needs a cached `7za.exe` or `ELECTRON_BUILDER_7ZIP_PATH` pointing to an installed copy.

```powershell
node scripts/build-vm-pair.mjs --updates
node scripts/serve-update.mjs
```

The builder verifies two installers under `release-pair/updates/`. `N` uses the current version. `N1` increments the patch version and includes test migrations. The server exposes the second build at `http://127.0.0.1:47831/` on the same machine. Never publish either test build.

- [ ] Install `N`, create a draft and open a terminal. Follow the [update guide](../user/updates.md).
- [ ] Choose **Cancel** at the running-work prompt and verify that the work continues.
- [ ] Finish the work and install the update. After restart, confirm the new version and the saved draft.
- [ ] Stop the local feed with **Ctrl+C**.

For a download-only development check, set `$env:TERRET_TEST_UPDATES = "1"` before `npm run dev`. Clear it afterwards with `Remove-Item Env:TERRET_TEST_UPDATES`.

## Test the WinGet manifests

Use a clean Windows VM with local manifests enabled. Set `$manifestDir` to the [prepared version directory](releases.md#publish-to-winget) in the VM. Choose a test location containing a space.

```powershell
winget install --manifest "$manifestDir" --silent --location "C:\Test Root"
```

- [ ] Check that Terret installs under the chosen root and creates its sibling data folder on first launch. The Nullsoft installer uses WinGet’s default `/S` and final `/D=` arguments.
- [ ] Match the publisher and `ProductCode` to the installed user’s uninstall entry under `HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall`. Electron Builder derives the key from `dev.terret.app`.
- [ ] Upgrade a previous version silently while Terret is running. Expect installer exit code `3`, mapped to `packageInUse`. Confirm running agents are undisturbed. Investigate other failures separately because exit code `2` can have several causes.
- [ ] Choose **Quit Terret** from the tray and retry. Verify that the upgrade reuses the registered location and retains data.
- [ ] With Terret closed, uninstall silently and check that the data folder remains.
