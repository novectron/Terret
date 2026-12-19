import { DelegateTask, TaskCancel, TaskSend, TaskStatus } from "@terret/protocol";

const delivery = "Terret delivers linked chat results automatically, even after your turn ends. Continue independent work. If nothing remains until a result arrives, briefly tell the user what you are waiting for and end your turn. Never use a native subagent wait tool, polling, sleep, watchers or scheduled wake-ups for a linked chat.";

export const delegationRules = `Ordinary tasks need no delegation. Fix small review findings yourself; start no child for them.
- Use the CLI's native subagent when it can run the child's model and settings. Wait for its result.
- Use \`delegate_task\` for another CLI's model, settings the user asked for, a separate worktree, or when the user names delegation. Read the \`delegation\` topic in \`terret_guide\` for the tool workflow.
- If a CLI or model is unavailable, say so. Never switch unasked or fall back to another route. Never create a child's checkout in the shell or in the task text; Terret creates it.
- Each new review or re-check is a new child with a brief, the findings and the objections, never a follow-up message.
- ${delivery} Cancel a child you replace or no longer need. At the running-child limit, defer the next launch until a result arrives. At the depth limit, do the work yourself. When told to go on without children, or with fewer, cancel the extras and start no replacement.
- As a child, do the work yourself. Start no children unless your task says to.
- Teams stay for several agents working together on one Goal and are offered to you first; delegation is for helpers the agent manages.`;

export const delegationGuide = {
  text: `Use delegate_task with a self-contained task and a title. It starts a new chat in this project without your transcript. Omit CLI and model to inherit yours. When changing CLI, specify a model or use that CLI's reported default. Worktree isolation starts at your checkout's last commit and leaves out uncommitted edits. Permissions inherit or step down. The user answers approvals in Terret.

Each launch, follow-up and cancellation needs its own requestId. Reuse the same ID and arguments when retrying that request. task_send can queue, steer or interrupt before sending. task_status retrieves a known child when the user asks about it or a notice needs clarification. task_cancel stops a child you no longer need, including its descendants.

${delivery}`,
};

export const delegationCatalog = {
  delegate_task: { schema: DelegateTask, description: "Start a linked chat for a self-contained task. " + delivery },
  task_status: { schema: TaskStatus, description: "Read one of your own children when asked or to clarify a notice. Do not poll." },
  task_send: { schema: TaskSend, description: "Queue, steer or interrupt and send to your child. Start a fresh child for a review or re-check." },
  task_cancel: { schema: TaskCancel, description: "Stop your child and its descendants and drop their queued work. Cancel children you replace or no longer need." },
};
export type DelegationTool = keyof typeof delegationCatalog;
