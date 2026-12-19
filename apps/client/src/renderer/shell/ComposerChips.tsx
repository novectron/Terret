import { Button } from "../ui/primitives.tsx";
import { type Project, type ProjectGit } from "@terret/protocol";
import { ChevronDown, Folder, GitBranch, Laptop, Lightbulb, MessageSquare, ListChecks, X } from "lucide-react";
import { useWorkspace } from "../state/workspace.ts";
import { draftStore } from "../state/composer-drafts.ts";
import { canUseWorktree } from "../state/draft-settings.ts";
import { useConnection } from "../state/connection.ts";
import { Menu, Popover } from "../ui/Popover.tsx";
import { useDisplayPath } from "../ui/path-display.ts";
import { NO_FOLDER } from "./SessionBits.tsx";
import type { ComposerTarget } from "./Composer.tsx";
import type { useComposerShell } from "./use-composer-shell.ts";
import { attachmentName, type ComposerDraft } from "./composer-input.ts";
import { DraftAttachment } from "./DraftAttachment.tsx";
import { ShellOutputChip } from "./ShellOutputChip.tsx";
import { QuoteChip } from "./QuoteChip.tsx";
import { WorktreeSettings } from "./WorktreeSettings.tsx";

/** Where a new chat works: its folder and, in a Git project, whether it gets a worktree. */
export function ComposerPlace({ project, projectGit, workspace, onError }: {
  project?: Project; projectGit?: ProjectGit; workspace?: "worktree" | "local"; onError(error: unknown): void;
}) {
  const shownPath = useDisplayPath();
  const projects = useWorkspace(s => s.projects);
  const projectId = draftStore(s => s.launch.projectId);
  const { updateDraft, chooseFolder } = useWorkspace.getState();
  const canWorktree = canUseWorktree(projectGit);
  return (
    <div className="composer-place">
      <Popover
        side="bottom"
        width={300}
        trigger={({ toggle }) => (
          <button type="button" className="chip" onClick={toggle} title={shownPath(project?.path)}>
            <Folder size={13} strokeWidth={1.75} /> {project?.name ?? NO_FOLDER} <ChevronDown size={12} />
          </button>
        )}
      >
        {(close) => (
          <Menu
            header="Folder"
            items={[{ id: "__chat", label: NO_FOLDER, selected: !projectId },
              ...projects.filter(p => !p.hidden).map(p => ({ id: p.id, label: p.name, description: shownPath(p.path), selected: p.id === projectId })),
              { id: "__choose", label: "Choose folder…" }]}
            onSelect={(id) => {
              close();
              if (id === "__choose") void chooseFolder().catch(onError);
              else updateDraft({ projectId: id === "__chat" ? null : id });
            }}
          />
        )}
      </Popover>
      {project && <Popover
        side="bottom"
        width={300}
        trigger={({ toggle }) => (
          <button
            type="button"
            className="chip"
            onClick={toggle}
            title={canWorktree ? "Where the agent works" : projectGit && !projectGit.isRepo ? "Worktrees need a git repository" : "Worktrees need at least one commit"}
          >
            {workspace === "worktree" ? <GitBranch size={13} strokeWidth={1.75} /> : <Laptop size={13} strokeWidth={1.75} />}
            {workspace === "worktree" ? "New worktree" : "Local"} <ChevronDown size={12} />
          </button>
        )}
      >
        {(close) => (
          <Menu
            header="Workspace"
            items={[
              {
                id: "local" as const,
                label: "Local",
                description: projectGit?.branch ? `Work in the project folder, on ${projectGit.branch}` : "Work in the project folder",
                selected: workspace !== "worktree",
              },
              {
                id: "worktree" as const,
                label: "New worktree",
                description: canWorktree ? "Work on a new branch in a separate folder" : projectGit && !projectGit.isRepo ? "Needs a git repository" : "Needs at least one commit",
                selected: workspace === "worktree",
                disabled: !canWorktree,
              },
            ]}
            onSelect={(id) => {
              updateDraft({ workspace: id });
              close();
            }}
          />
        )}
      </Popover>}
      {project && workspace === "worktree" && <WorktreeSettings key={project.id} projectId={project.id} />}
    </div>
  );
}

/** What the next message carries besides its text. */
export function ComposerChips({ target, content, changeContent, onError, leavePlan,
  planMode, stagedGoal, team, sending, working, empty, shell }: {
  target: ComposerTarget;
  content: ComposerDraft; changeContent(update: (draft: ComposerDraft) => ComposerDraft): void; onError(error: unknown): void;
  leavePlan(): void; planMode?: boolean; stagedGoal?: boolean; team: boolean; sending: boolean; working: boolean; empty: boolean;
  shell: ReturnType<typeof useComposerShell>["state"];
}) {
  const shownPath = useDisplayPath();
  const client = useConnection(s => s.client);
  const archived = target.kind === "session" && target.archived;
  const limitHint = target.kind === "session" && target.limitHint;
  return <>
    <div className="composer-context">
      {planMode && !team && <span className="composer-plan-indicator">
        <Lightbulb size={14} aria-hidden="true" /> Plan mode
        {!archived && <Button title="Leave plan mode" aria-label="Leave plan mode"
          disabled={working || sending} onClick={leavePlan}><X size={13} /></Button>}
      </span>}
      {!team && stagedGoal && content.goal && <span className="chip chip-removable" title="Set before the first prompt">
        Goal · {content.goal.objective}
        <button type="button" aria-label="Remove goal" onClick={() => changeContent(d => ({ ...d, goal: undefined }))}><X size={12} /></button>
      </span>}
      {content.plan && <span className="chip chip-removable" title={content.plan.text}>
        <Lightbulb size={13} /> {content.plan.planAction === "implement" ? "Implement plan" : "Revise plan"}
        <button type="button" aria-label="Remove plan" onClick={() => changeContent(d => ({ ...d, plan: undefined }))}><X size={12} /></button>
      </span>}
      {content.findings?.map(f => <span key={f.id} className="chip chip-removable" title={f.text}><ListChecks size={13} /><span>{f.title}</span>
        <button type="button" aria-label={"Remove finding " + f.title}
          onClick={() => changeContent(d => ({ ...d, findings: d.findings?.filter(v => v.id !== f.id) }))}><X size={12} /></button>
      </span>)}
      {content.chats?.map(chat =>
        <span key={chat.id} className="chip chip-removable" title="Shares this chat and future messages when sent">
          <MessageSquare size={13} /><span>{chat.title}</span>
          <button type="button" aria-label={"Remove chat " + chat.title}
            onClick={() => changeContent(d => ({ ...d, chats: d.chats?.filter(c => c.id !== chat.id) }))}><X size={12} /></button>
        </span>)}
      {content.reviewComments?.map((comment, i) =>
        <span key={i} className="chip chip-removable" title={comment.text}><span>{comment.label}</span>
          <button type="button" aria-label={`Remove review comment on ${comment.label}`}
            onClick={() => changeContent(d => ({ ...d, reviewComments: d.reviewComments?.filter((_, j) => j !== i) }))}><X size={12} /></button>
        </span>)}
      {content.quotes?.map((quote, i) =>
        <QuoteChip key={i} text={quote.text} reply={quote.reply}
          onRemove={() => changeContent(d => ({ ...d, quotes: d.quotes?.filter((_, j) => j !== i) }))} />)}
      {content.terminalSelections?.map((selection, i) =>
        <span key={i} className="chip chip-removable" title={selection.text}>Terminal selection
          <button type="button" aria-label="Remove terminal selection"
            onClick={() => changeContent(d => ({ ...d, terminalSelections: d.terminalSelections?.filter((_, j) => j !== i) }))}><X size={12} /></button>
        </span>)}
      {target.kind === "session" && shell?.pending.map(output =>
        <ShellOutputChip key={output.id} output={output} sending={sending}
          onRemove={() => void client?.request("terminal.command.discard", { sessionId: target.sessionId, id: output.id })
            .catch(onError)} />)}
      {content.attachments.map(chip => (
        <span key={chip.id} className="chip chip-removable" title={chip.part.type === "skill" ? chip.part.name : shownPath(chip.part.path)}>
          <DraftAttachment part={chip.part} />
          <button type="button" aria-label={`Remove ${attachmentName(chip.part)}`}
            onClick={() => changeContent(d => ({ ...d, attachments: d.attachments.filter(a => a.id !== chip.id) }))}>
            <X size={12} />
          </button>
        </span>
      ))}
      {!limitHint && working && !empty && <span className="composer-queue-hint">{target.kind === "session" && target.fabricTurn ? "Will send after the team turn" : "Will send after the current turn"}</span>}
    </div>
  </>;
}
