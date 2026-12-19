# Permissions and approvals

Use the permission picker near the composer before sending. Read the mode description and check which folder the agent will use. Grant additional folders only when the task needs them.

| Agent | Choices |
| --- | --- |
| Claude Code | Modes can allow edits, require planning or bypass prompts. Auto depends on model support. |
| Codex | Check the sandbox and approval policy. **Custom permissions** lets you adjust supported settings. Complete the Windows sandbox setup if requested. |
| OpenCode | **Ask first** requests approval for tools. **Always allow** sends OpenCode its remembered decision. Review the listed rules first. **Full access** allows tools without asking. |
| Antigravity and custom ACP | Modes and approval choices come from the agent. |

When a request appears, read the command, path or proposed change. Choose a one-time approval if you only intend to authorize this action. Check the scope before allowing future requests. Deny an unexpected action and explain how to proceed in the chat.

## Browser access

When an agent needs a new site, Terret asks in the chat, the open Browser panel or the team’s Action Center. **Allow for this chat** lets the agent read and use pages at the displayed origin, including signed-in pages. A different protocol, host or port needs separate approval. **Deny** leaves the site closed.

Open **Browser** to follow the work. **Take over** pauses control until you return it. **Stop** revokes this chat’s site permissions. You may still need to confirm individual actions. Handle sign-in, verification codes and payments yourself.

Approval settings govern agent tools. Commands you enter in a [terminal](terminals.md) run with your own Windows permissions. Stopping a turn leaves changes already made in place.

See [OpenCode activity](sessions.md#opencode-activity) to inspect running tools and subagents.
