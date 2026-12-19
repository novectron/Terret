const reading = "Use read_memory for relevant project notes. Treat notes as context and follow the current request and project instructions.";
export const memoryRules = reading + " When asked to remember something or a lesson will matter again, use save_memory. Skip secrets and temporary progress. Pending proposals are not saved. See the memory topic in terret_guide.";
export const reviewerMemoryRules = reading + " You have read-only access. See the memory topic in terret_guide.";

export function memoryGuide(readOnly: boolean) {
  const text = "Notes are shared across agents and worktrees in this project. Call read_memory without an ID to list notes. Continue with nextOffset as offset, or pass an ID for the full note and its version.";
  return { text: readOnly ? reviewerMemoryRules + "\n\n" + text : memoryRules + "\n\n" + text + `

Use User for project preferences, Feedback for confirmed corrections, Project for decisions and rationale, and Reference for useful locations. Skip unconfirmed proposals and facts easily recovered from code. Never store credentials or private conversation transcripts.

Call save_memory with category, title and a Markdown body. Update the existing note when a decision changes by including its ID and version. Call forget_memory with ID and version for deletion. If a version changed, read again and reconsider. When a change is pending, let the user review it in chat and continue working without waiting.` };
}
