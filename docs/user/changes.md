# Changes and commits

Open **Changes** in a Git session. Start with **All uncommitted changes**. To see what changed since staging, choose **Against staged index**. To review branch work, choose **Against base branch** and select the reference.

- Choose **Show changes side by side** to compare the old and new text in two columns. Refresh after editing files elsewhere.
- Open **Checkpoints** to see every turn that changed files in a Git project. Select a turn to see its changes, or choose **Restore files…** to go back to the files from before it. Restoring replaces later edits to the files you select.
- Open a turn's changes to review that part of the conversation. Concurrent work in the same folder may appear there too. Add review comments to the next prompt if you want the agent to revise the patch.

## Commit selected files

Wait for the turn to finish. Return to **All uncommitted changes**, check the files to include, enter a **Commit message** and choose **Commit selected files**. Selection applies to whole files. Review mixed edits carefully. Use **Open commit diff** to verify the result.

Rewinding conversation history and restoring files are separate operations. Claude Code can rewind files. Codex and OpenCode conversation rewind leaves files in place. Read the confirmation before restoring a file snapshot.

## Sync a branch

In an idle project session, open **Changes** and select a remote beside the current branch. The arrows show commits ahead of and behind the last fetched branch. Choose **Git → Fetch** to update that comparison. A detached checkout needs a branch before you can publish it.

- **Push** shows the local commit and destination before publishing. Only commits on the selected branch are sent. The first push sets the upstream if the branch has none.
- **Pull** updates from the tracked remote only when the checkout is clean and a fast-forward is possible. Wait for other sessions using that checkout to finish. If the branches have diverged, reconcile them in Terminal.

## Create a GitHub pull request

You need a GitHub.com remote and the [GitHub CLI](https://cli.github.com/). In **Terminal**, run `gh auth login` if you haven’t signed in.

1. In **Changes**, select the GitHub remote and choose **Git → Create pull request**.
2. If Terret finds an existing pull request, follow its link. Otherwise, review the destination branch and push your commits if prompted.
3. Check the base branch, title and description. Leave **Draft** on to share work in progress or clear it to request review. Choose **Create pull request**.

If the connection closes while publishing, refresh the branch and check GitHub before retrying.
