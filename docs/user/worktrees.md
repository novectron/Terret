# Worktrees and handoffs

**Local** uses the current checkout. **New worktree** gives a session its own folder and branch. Start with a Git repository that has at least one commit. Choose the workspace before the first prompt and check the base branch. Uncommitted edits in your checkout stay there.

## Move an existing conversation

1. Wait for the local session to finish its turn. In **Changes**, choose **More → Move to a worktree…**.
2. Review the source checkout, changed paths and any ignored setup files to copy. The new branch starts at the displayed commit. Staged changes retain their staging.
3. Name the branch and review the optional setup command. It runs in the new folder. Leave cleanup unchecked to keep changes in the original checkout.
4. Choose **Move conversation**. Verify the new path and [diff](changes.md). Keep any original-files backup until you've checked both folders.

## Clean up a worktree

Terret can block cleanup when another conversation uses the checkout or the backup is on another volume. Before removing a worktree during archive, [commit the changes](changes.md#commit-selected-files) you want to keep. Removing the worktree discards its uncommitted changes and leaves the Git branch in place.
