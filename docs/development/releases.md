# Windows release process

This guide is for maintainers publishing Terret for Windows x64. To run Terret, [build from source](../../README.md#build-from-source) or [update an existing installation](../user/updates.md).

## Prepare a release

1. Start from a clean checkout with the [Windows development prerequisites](../../CONTRIBUTING.md#set-up-on-windows-x64).
2. Set the stable version in the root and workspace `package.json` files. Use `major.minor.patch` without a leading `v`. Update the lockfile and [WinGet templates](../../packaging/winget/). The packaging check compares the root and desktop client versions.
3. Move the release entries in the [changelog](../../CHANGELOG.md) under `## [<version>]`. Leave an empty `## [Unreleased]` section above them. The workflow uses the versioned section for the GitHub release notes.
4. Check the copyright year and the GitHub owner and repository in [electron-builder.yml](../../apps/client/electron-builder.yml). The workflow checks that the update feed matches the repository running it.

## Package and verify

Run these commands from the repository root in PowerShell.

```powershell
npm ci
npm run typecheck
npm test
npm run build
node scripts/third-party-notices.mjs --check
npm run package
node scripts/verify-release.mjs
```

If the notices check fails after a dependency change, [regenerate the notices](../../CONTRIBUTING.md#dependency-and-protocol-updates), review the diff and commit it before packaging again.

The [release verifier](../../scripts/verify-release.mjs) checks the installer against `release/latest.yml`, including its version, name, SHA-512 digest and size when supplied. It also checks the unpacked desktop app, update feed, server, workers, native terminal files and license notices. Local packaging does not publish a release.

## Exercise the updater locally

For changes to the updater or database migrations, follow the [local update test](installer-testing.md#exercise-the-updater-locally) before drafting a release.

## Publish on GitHub

1. On the prepared revision, run [Draft Windows release](../../.github/workflows/release.yml) from **Actions**. The workflow rejects existing tags and empty release notes. It runs the checks on Windows and creates a draft for `v<version>` at the selected commit.
2. Review the release notes and verify that the draft contains `Terret-<version>-setup.exe`, `latest.yml` and the installer’s `.blockmap` if generated. Keep the installer and manifest from the same build. See [update security](../../SECURITY.md#what-to-trust).
3. Complete the [Windows installer checklist](installer-testing.md#test-the-release-candidate) with the draft installer. Publish the draft as a stable release after the checks pass.
4. From an earlier build with updates enabled, check that Terret discovers the published release.

## Publish to WinGet

Use the published installer for the stable version. Replace `<version>` with the numeric version throughout.

1. Copy the three [manifest templates](../../packaging/winget/) to `manifests/t/Terret/Terret/<version>/` in a fork of [microsoft/winget-pkgs](https://github.com/microsoft/winget-pkgs).
2. Check `PackageVersion` in all three files. The download URL uses the tag `v<version>` and the filename `Terret-<version>-setup.exe`.
3. Download the installer from that URL. Run `Get-FileHash -Algorithm SHA256 .\Terret-<version>-setup.exe` and copy the hash into `InstallerSha256`.
4. Run `winget validate --manifest <directory>` against the version directory. Complete the [WinGet installer checks](installer-testing.md#test-the-winget-manifests).
5. Submit a pull request for that version only. Follow the [WinGet validation guide](https://github.com/microsoft/winget-pkgs/blob/master/doc/Validation.md) and the repository’s pull request checklist.
