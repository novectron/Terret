# Security

## Supported versions

Only the latest release receives security fixes.

## Report a vulnerability privately

Use only [GitHub private vulnerability reporting](https://github.com/novectron/Terret/security/advisories/new). Keep details out of public issues and pull requests. Include affected versions, impact and minimal reproduction steps. Remove secrets, personal paths and conversation content.

One person maintains Terret. Expect an acknowledgment within two weeks when possible. A fix may take longer depending on the impact and complexity.

## What to trust

- **Accounts.** Your CLI handles provider sign-in and credential storage. Terret can open its login command and show account status. Keep credentials out of prompts, arguments and custom agent environment fields. Terret saves those settings.
- **Local access.** The server listens on loopback. Clients must present the discovery token in their opening handshake. Protect the data folder, including `terret-server.json`, transcripts, attachments and backups. A process with access to that token can act as a client.
- **Execution.** Terminals, CLI processes and setup commands run with your Windows account's permissions, subject to the CLI's own restrictions. A worktree separates files but provides no security boundary. Only open trusted projects and run trusted agents. Your CLI may send code and prompts to its provider.
- **Updates.** The updater checks the installer against the SHA-512 digest in release metadata. Builds are unsigned. Anyone who can replace both files can supply a matching digest. Use the project's release channel and protect publishing access.
