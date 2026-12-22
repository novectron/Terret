# Teams

Create a team when several agents need to discuss a goal, divide tasks and review each other's work. For a single helper, try [delegation](delegation.md).

## Create a team

[Connect your agents](agents.md) first. Claude Code, Codex and OpenCode 2 can join a team. Antigravity and custom ACP agents can join when the installed version supports HTTP tools, native instructions and resuming conversations. **New team** lists only the ones that do. Their approval requests come to you, and messages sent while they work wait for the next turn.

1. In **Settings → Harnesses**, enable **Terret integrations** and **Agent teams**. Set your display name in **General** so agents can address you.
2. Hover over a project folder in the sidebar and choose **New team**. Describe the goal, add agents with distinct names and check each model, effort and permission mode.
3. Choose **Shared folder** for direct edits or **Separate folder per task** for isolated changes you merge after acceptance. Separate folders require a Git project with a commit. Enable **Planning** if you want agreement on a plan before edits. Approving the plan ends Planning.

## Review and manage work

Follow discussions in **Threads**. Mention an agent with `@` in General. Open the **Action Center** for everything else. **Overview** lists the decisions and approval requests waiting for you, what each agent is doing and recent activity. **Tasks** shows assignments and submissions by stage. **Swarm** maps the threads and tasks, with each agent on the task it is working on and the others in the break room. Select an agent or a task to open its details on the right. Review the diff before merging an accepted task.

Use an avatar to hold or resume a member. **Team options → Stop team…** interrupts all members and holds deliveries. Resume each member from its avatar.

The Action Center shows short commands and simple tools with **Deny** and **Allow once**. **Review in chat** opens the original request with the agent’s full set of choices. For file changes, choose **Review changes** to inspect the proposed diff before approving it.

Choose **Team options → Archive team** to hide a stopped or finished team on this device. Its chats, tasks and checkpoints stay intact. Choose **Restore** in **Archive** to return it to the sidebar. Restoring leaves held agents on hold.
