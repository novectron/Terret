# Delegation

In a Claude Code or Codex project chat, an agent can start a linked child chat, send follow-ups and receive its result. Terret's delegation tools are separate from a CLI's built-in subagents.

1. Open **Settings → Harnesses**. Turn on **Terret integrations** and **Delegation**. Set **Running children per chat** to limit concurrent work. Set **Delegation depth** to 1 to allow direct children only.
2. Start or resume a solo chat in a project. Try “Delegate a review of the last commit to a new Codex chat. Ask for test gaps only. Do not edit files.”
3. Expand the parent in the sidebar or follow the link in the conversation. Inspect the child's work and answer approval requests yourself. Results return to the parent automatically.

The parent can finish its turn while a child works. **View progress** opens the subagents panel. When a result arrives, Terret resumes the parent or delivers the result to its active turn if the CLI supports steering.

Give the helper a self-contained task. It starts without the parent's transcript and inherits the same or narrower permissions. For independent edits, ask for a separate [worktree](worktrees.md). It starts at the last commit, so commit any changes the helper needs first.

These tools are unavailable in folderless chats, team member sessions and OpenCode or ACP parent sessions. Use [Teams](teams.md) for ongoing coordination.
