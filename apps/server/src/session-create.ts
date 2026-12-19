import { usesQueue } from "./session-membership.ts";
import { stopGuard } from "./session-dispatch.ts";
import { newSessionRow } from "./session-row.ts";
import type { PlanDestination } from "./session-plan.ts";
import { rmdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { removeWorktree } from "@terret/git";
import {
  CHATS_PROJECT_ID,
  defaultTeamPermission,
  ErrorCode,
  RpcError,
  emptyView,
  type SessionView,
  type Workspace,
  type SessionDraft,
  SessionSettings,
  type SessionSummary,
  type UserInput,
} from "@terret/protocol";
import type { TeamMemberRow } from "@terret/store";
import { soloLaunchSettings } from "./session-defaults.ts";
import { requireWorktreeFolder, createSessionWorktree, type WorktreeOptions } from "./session-worktree.ts";
import { DEFAULT_TITLE, titleFrom } from "./session-title.ts";
import type { SessionCore } from "./session-core.ts";
import * as registry from "./harness-registry.ts";
import * as projects from "./projects.ts";
import * as sessionTeam from "./session-team.ts";
import * as launch from "./launch-config.ts";
import * as sessionInput from "./session-input.ts";

type CreateOptions = {
  input?: UserInput;
  dispatchId?: string;
  workspace?: Workspace;
  member?: Pick<TeamMemberRow, "teamId" | "displayName">;
  worktree?: WorktreeOptions;
  recordSetup?: (id: string) => void;
  destination?: PlanDestination;
  share?: Pick<PlanDestination, "cwd" | "sharedWorktree">;
  afterSetup?: () => void;
};

export async function create(core: SessionCore, folderId: string | null | undefined, harnessId: string, draft: Partial<SessionDraft>, options?: CreateOptions) {
  const id = randomUUID();
  core.pendingCreates.add(id);
  try { return await createSession(core, id, folderId, harnessId, draft, options); }
  finally { core.pendingCreates.delete(id); }
}

async function createSession(core: SessionCore, id: string, folderId: string | null | undefined, harnessId: string, draft: Partial<SessionDraft>,
  { input, dispatchId, workspace, member, worktree: options, recordSetup, destination, share, afterSetup }: CreateOptions = {},
): Promise<SessionSummary> {
  const harness = registry.harness(core, harnessId);
  harness.validatePermission?.(draft, !!member);
  if (draft.launch && (member || draft.launch.harness !== harnessId)) throw new Error("Choose launch options for this chat's CLI.");
  if (draft.launch && harness.normalizeLaunch) draft = { ...draft, launch: { harness: harness.id, ...harness.normalizeLaunch(draft.launch) } };
  const projectId = folderId ?? CHATS_PROJECT_ID;
  const chat = projectId === CHATS_PROJECT_ID;
  if (chat && (member || workspace === "worktree")) throw new RpcError(ErrorCode.InvalidParams, "Worktrees and teams need a project folder");
  const project = chat ? undefined : projects.projectForSession(core, projectId);
  if (project?.discovered && !destination) await projects.requireAddedFolder(core, project.path);
  if (member) await sessionTeam.checkMember(core, projectId, member.teamId, harness);
  const now = Date.now();
  const solo = !member;
  const defaults = solo ? core.harnessDefaults() : undefined;
  if (solo && project && !destination && !share && workspace === undefined) {
    const choice = project.defaults?.[harnessId]?.workspace ?? defaults?.[harnessId]?.workspace;
    if (choice === "worktree" && (await projects.projectGit(core, projectId)).hasCommits) workspace = choice;
  }
  const checkout = project && workspace === "worktree" ? await createSessionWorktree(core.checkpoints, core.worktreesDir, project, id, options) : undefined;
  const privateFolder = chat && !destination ? projects.newChatFolder(core, id) : undefined;
  const cwd = share?.cwd ?? destination?.cwd ?? checkout?.cwd ?? project?.path ?? privateFolder!;
  const worktree = checkout?.worktree ?? null;
  let settings: SessionSettings;
  let launchCatalog: SessionView["catalog"];
  try {
    if (worktree) requireWorktreeFolder(worktree.path, cwd);
    if (destination) {
      settings = destination.settings;
    } else if (solo) {
      settings = await soloLaunchSettings(harness, project?.path ?? core.chatsDir, draft, project?.defaults, defaults, cwd,
        catalog => { launchCatalog = catalog; });
    } else {
      settings = { model: draft.model ?? null, effort: draft.effort ?? null, mode: draft.mode ?? defaultTeamPermission, planMode: !!draft.planMode };
      if (member) settings = launch.withoutTeamPlan(harness, settings);
    }
    if (registry.harness(core, harnessId) !== harness)
      throw new RpcError(ErrorCode.Conflict, "The agent configuration changed. Try starting the chat again.");
    if (project && (core.removingProjects.has(projectId) || !core.repos.projects.getProject(projectId))) {
      throw new RpcError(ErrorCode.Conflict, "The project is being removed");
    }
    const row = newSessionRow({
      id,
      projectId,
      harness: harnessId,
      cwd,
      title: input ? titleFrom(input) : DEFAULT_TITLE,
      settings,
      createdAt: now,
      updatedAt: now,
      worktree,
      sharedWorktree: share?.sharedWorktree ?? destination?.sharedWorktree,
    });
    if (member) {
      core.repos.transaction(() => {
        core.repos.sessions.insertSession(row);
        core.repos.teams.insertTeamMember({ ...member, sessionId: id, held: false, joinedAt: now });
        core.fabric?.join(member.teamId, id, member.displayName);
        core.fabric?.inheritLimit(id);
      });
    } else if (recordSetup || destination) {
      core.repos.transaction(() => {
        core.repos.sessions.insertSession(row);
        recordSetup?.(id);
        for (const [name, enabled] of Object.entries(destination?.mcpChoices ?? {})) core.repos.sessionSettings.setMcpChoice(id, name, enabled);
      });
    } else {
      core.repos.sessions.insertSession(row);
    }
  } catch (err) {
    try {
      if (worktree && project) await removeWorktree(project.path, worktree.path, { deleteBranch: worktree.branch });
      if (privateFolder) rmdirSync(privateFolder);
    } catch (cleanup) {
      core.log.warn("could not clean up uncommitted conversation folder", { cwd, err: String(cleanup) });
    }
    throw err;
  }
  afterSetup?.();
  const entry = core.register(core.repos.sessions.getSession(id)!, emptyView(settings, "starting"));
  entry.toolCatalog = launchCatalog;
  const { current } = stopGuard(core.repos, id);
  const checkpoint = member && sessionTeam.checkpointJoin(core, entry);
  core.publishSummary(entry);

  try {
    if (input && usesQueue(core, entry)) {
      await core.turnQueue.enqueue(id, { origin: "private", input });
    } else {
      await core.lifecycle.launch(entry, { before: checkpoint });
      if (input && current()) await sessionInput.send(core, id, input, undefined, dispatchId);
    }
  } catch (err) {
    core.lifecycle.fail(entry, err);
    throw err;
  }
  return core.publicSummary(entry);
}
