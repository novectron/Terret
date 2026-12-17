# Composer and attachments

Type a prompt at the bottom of a chat. Use `@` to look up a project file or `/` to see commands available in the session. Check the model and effort before sending. Switch chats to leave a draft for later.

## Include a file

Choose **Add → Attach files**, drop a file into the composer or paste an image. Check the attachment chips and remove anything you don't want to send. If a file has disappeared, reattach it or remove it before retrying.

- Claude Code accepts document contents. Codex receives document paths as mentions, using a copy when needed.
- OpenCode supports file references, images, plain text and PDFs.
- Antigravity and other ACP agents receive file links. Images require image support and embedded text or PDFs require embedded context support.

## Follow up

While a turn is running, queue the next prompt to send after it finishes. To guide the current turn, use **Send immediately** (Ctrl+Enter by default) when the composer offers it. Claude Code, Codex and OpenCode support steering. In Antigravity, use [Steer](agents.md#working-with-acp-agents). **Interrupt and send** ends the current turn and can leave partial edits.
