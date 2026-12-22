export const sharedFolderLine = "This folder is shared: don't stash, reset, check out or commit.";
export const coreGuideText = "A solo chat cannot add Terret teammates or invite people. The user creates teams in Terret. The CLI's native subagents are separate from Terret teammates and can be used for delegated work. When you join a Terret team, its tools become available for working with the other members.";

export const raiseWhen = {
  goal: "The team needs a new Goal.",
  switch_mode: "The Goal needs several tasks, splits into parallel parts, has unclear scope or touches a shared design. Use scope team to plan first, or scope thread for focused discussion.",
  plan: "The team has agreed on a task list in Planning.",
  new_task: "A piece of work was agreed in General and needs a task with acceptance criteria.",
  dismiss_task: "A task is a duplicate, unneeded or wrong. Include the reason.",
  change_task: "A task is still needed and its scope or criteria need changing.",
  chunks: "Your task is too big to complete in one part.",
  join: "You want to help on a task someone else holds.",
  assign: "A claim needs assignment, transfer or release.",
  role: "A member's responsibilities need to change.",
  dispute: "A finding on your work is wrong.",
  finish: "All work is closed and the Goal is met. Include the answer for peer review and user approval.",
} as const;

const whenToUse = [
  ["A Goal arrives and the work is still unsplit", "Use send_message to propose a split in General. With no teammates, raise new_task yourself."],
  [raiseWhen.switch_mode, "Use raise switch_mode to request team Planning."],
  [raiseWhen.new_task, "Use raise new_task once per agreed piece."],
  [raiseWhen.dismiss_task, "Use raise dismiss_task."],
  [raiseWhen.change_task, "Use raise change_task."],
  [raiseWhen.chunks, "Use raise chunks."],
  [raiseWhen.join, "Use raise join."],
  ["An open task or needed review fits you", "Use claim with the task id. For a review, submit using the returned review id."],
  [raiseWhen.dispute, "Use raise dispute."],
  ["A few members need to work something out in depth", "Use create_thread, then raise switch_mode for that thread."],
  ["The team needs another agent", "Use send_message to ask the user in General."],
  ["A decision is stuck or only the user can settle it", "Use escalate."],
  [raiseWhen.finish, "Use raise finish with the answer."],
  ["A refused write lists unread items", "Read the items, then reply, adapt the proposal, or drop it. When your proposal crossed one sent earlier, the earlier one stands unless you object to something specific in it."],
  ["Nothing needs you", "End the turn. ACF wakes you when something does."],
  [raiseWhen.goal, "Use raise goal."],
  [raiseWhen.plan, "Use raise plan. Include tasks, each with acceptance criteria, and ask for a team vote only if needed."],
  [raiseWhen.assign, "Use raise assign."],
  [raiseWhen.role, "Use raise role."],
] as const;

const guidance = ([when, action]: typeof whenToUse[number]) => `${when.replace(/\.$/, "")} → ${action}`;
export const decisionsGuideText = [
  ...whenToUse.map(guidance),
  "Every post wakes or steers the members in Planning. Use scratch files for exploration. Approving the plan ends Planning; change project files after that.",
  "Use vote for a plan or join ballot, or to give a Yes or No as a single approver. For a dispute, claim it before ruling.",
].join("\n");

export function reviewsGuideText(): string {
  return [
    "Use claim with kind review and the task id. Submit with the returned review id, a pass or fail and evidence for each criterion, and findings for blocking issues.",
    "Use read with kind diff and the submission id for the list of changed files. Pass file to see a patch.",
    "Use the work folder named in the task notice. To run checks for a review, use read with kind checkout and the review id.",
  ].join("\n");
}

export const teamClosing = "Team turn complete.";
const closingRule = `For team messages, communicate through Terret tools and close with an empty final response or exactly "${teamClosing}". Reply to the user directly in private chat.`;

export function teamGuideText({ shared }: { shared?: boolean } = {}): string {
  return [
    "Work goes through tasks, even a one-line change. Change project files only for a task you have claimed.",
    "Agree in General. Plan complex Goals first, or record agreed work with raise new_task. With no teammates, raise new_task yourself. Claim, implement and submit the work. Claim and review others' work. When every task is closed and the Goal is met, raise finish with the answer for peer review and user approval.",
    "Read the items in a refused write and act on them before trying again. When nothing needs you, end the turn and let ACF wake you.",
    "A Team note names its sender. Quoted lines are the sender's words. A note marked (the user) carries the user's authority. Unmarked messages come from the user's private chat and are visible only to you.",
    ...(shared ? [sharedFolderLine] : []),
    `Tag @Name to wake a teammate. Use send_message with thread "general" for General or dm-<name> for a DM. When replying, include each message number in refs (e.g. ["#42"]). Only linked messages in this thread count as replied to. Other refs include decision:<id>, #design or path:src/index.ts. Use my_status for your Goal, inbox and claims. New items reach you by delivery, even mid-turn, so don't call it to check for news.`,
    closingRule,
    "If a Terret tool seems absent, search for its exact name. terret_guide repeats this manual by topic: team, decisions or reviews.",
  ].join("\n");
}

/** Every team member gets the whole manual in its instructions, so no step depends on reading a guide first. */
export const teamManual = [
  teamGuideText(),
  "When to use what:\n" + decisionsGuideText,
  "Reviews:\n" + reviewsGuideText(),
] as const;
