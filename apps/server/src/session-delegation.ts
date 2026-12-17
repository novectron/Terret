import { isTeamMember } from "./session-membership.ts";
import { realpathSync, statSync } from "node:fs";
import { folderKey, insideFolder } from "@terret/platform";
import { repoInfo } from "@terret/git";
import type { HarnessSession } from "@terret/harness-api";
import { CHATS_PROJECT_ID, isModeEligibleForModel, type HarnessCatalog, type ModelOption, type SessionSummary } from "@terret/protocol";
import type { Delegation, SessionRow, TurnQueueRow } from "@terret/store";
import { type DelegationTool } from "./delegation-guide.ts";
import { delegationPermission, requireDelegationPermission } from "./delegation-permissions.ts";
import * as registry from "./harness-registry.ts";
import { confirmedPermission } from "./launch-config.ts";
import * as projects from "./projects.ts";
import type { SessionCore } from "./session-core.ts";
import { newSessionRow } from "./session-row.ts";
import { createDelegatedWorktree } from "./session-worktree.ts";
import { trackDelivery } from "./session-entry.ts";

function validateDefaultLaunchMode(catalog: HarnessCatalog, model: ModelOption, modeId: string) {
  const mode = catalog.modes.find(m => m.id === modeId);
  if (!mode || mode.disabledReason || !isModeEligibleForModel(mode.id, model, catalog))
    throw new Error(mode?.disabledReason ?? "This model or CLI does not offer the required permission mode.");
}

export function delegationTools(core: SessionCore, id: string) {
  const entry = core.entries.get(id);
  if (!entry || isTeamMember(core, entry.summary.id) || entry.summary.projectId === CHATS_PROJECT_ID ||
    !core.harnesses.get(entry.summary.harness)?.delegationPolicy) return;
  return (name: DelegationTool, toolInput: unknown, current: () => boolean) => {
    const work = core.delegation.call(id, name, toolInput, current);
    return name === "delegate_task" ? trackDelivery(core, work) : work;
  };
}

export function delegationCaller(core: SessionCore, id: string) {
  const entry = core.entry(id);
  const turn = core.view(entry).activeTurnId;
  if (!turn || turn === entry.dispatch.stoppedTurn || core.turnQueue.isStoppingSolo(id) || !core.isBusy(entry, "turn") || isTeamMember(core, entry.summary.id) ||
    entry.summary.archived || entry.goingOffline || core.repos.delegation.get(id)?.state === "stopped")
    throw new Error("Delegation requires an active turn in this project chat.");
  return turn;
}

export async function delegateFolder(core: SessionCore, summary: Pick<SessionSummary, "projectId" | "cwd">) {
  const project = projects.projectForSession(core, summary.projectId);
  await projects.requireAddedFolder(core, project.path);
  await projects.requireAddedFolder(core, summary.cwd);
  if (!statSync(summary.cwd, { throwIfNoEntry: false })?.isDirectory()) throw new Error("The project checkout is unavailable.");
  if (!insideFolder(realpathSync.native(project.path), realpathSync.native(summary.cwd))) {
    const [root, checkout] = await Promise.all([repoInfo(project.path), repoInfo(summary.cwd)]);
    if (!root || !checkout || folderKey(root.commonDir) !== folderKey(checkout.commonDir) ||
      !insideFolder(realpathSync.native(checkout.root), realpathSync.native(summary.cwd)))
      throw new Error("The checkout is outside the parent's project. Choose a folder in the project first.");
  }
  return project;
}

export async function prepareDelegate(core: SessionCore, { id, parentId, spec }: Delegation, check: () => void) {
  const parent = core.entry(parentId);
  const summary = parent.summary;
  const project = await delegateFolder(core, summary);
  check();
  const harness = registry.harness(core, spec.cli ?? summary.harness);
  const probe = await registry.probeHarness(core, harness.id);
  if (!probe.installed || probe.auth.state === "signed-out")
    throw new Error(`${harness.displayName} is unavailable. Tell the user which CLI could not start.`);
  const catalog = await harness.catalog(summary.cwd);
  const same = harness.id === summary.harness;
  const requestedModel = spec.model ?? (same ? summary.settings.model ?? summary.settings.appliedModel : undefined);
  const model = requestedModel ? catalog.models.find(m => m.id === requestedModel || m.resolvedModel === requestedModel)
    : catalog.models.find(m => m.id === catalog.configuredModel) ?? catalog.models.find(m => m.isDefault);
  if (!model || model.creditGated || spec.effort && !model.efforts.some(e => e.id === spec.effort))
    throw new Error("The requested model or effort is unavailable. Tell the user which choice could not start.");
  check();
  const live = parent.live!;
  const confirmed = await confirmedPermission(live);
  const permission = delegationPermission(registry.harness(core, summary.harness), harness, { ...live.settings(), permissionReport: confirmed }, spec);
  if (permission.planMode && !harness.capabilities.planMode) throw new Error("This CLI did not report support for plan mode.");
  if (permission.mode === "custom" && harness.validateLaunchChoice) harness.validateLaunchChoice(catalog, { permission });
  else validateDefaultLaunchMode(catalog, model, permission.mode);

  let cwd = summary.cwd;
  let worktree: SessionRow["worktree"] = null;
  let cleanup: (() => Promise<unknown>) | undefined;
  if (spec.isolation === "worktree") {
    ({ cwd, worktree, cleanup } = await createDelegatedWorktree(core.worktreesDir, project.path, id, cwd, check,
      folder => projects.requireAddedFolder(core, folder)));
  }
  const current = parent.live?.settings();
  const now = Date.now();
  const row = newSessionRow({
    id, projectId: project.id, harness: harness.id, cwd, title: spec.title, titleChosen: true,
    settings: { ...permission, extraRoots: [], model: model.id, effort: spec.effort ?? (same && model.id === current?.model ? current.effort : null),
      ...(same && current?.launch && { launch: harness.delegatedLaunch?.(current.launch, model.id) ?? current.launch }) },
    createdAt: now, updatedAt: now, autoResume: false, worktree,
    sharedWorktree: worktree ? null : summary.worktree ?? summary.sharedWorktree,
  });
  return { row, cleanup };
}

export async function checkDelegatedDispatch(core: SessionCore, row: TurnQueueRow, live: HarnessSession) {
  const { summary } = core.entry(row.sessionId);
  const savedRoots = summary.settings.extraRoots ?? [];
  const workspace = await live.readWorkspace?.();
  const cwd = folderKey(summary.cwd);
  if (folderKey(live.handle().cwd) !== cwd || workspace && folderKey(workspace.cwd) !== cwd)
    throw new Error("The CLI's working directory differs from this chat's selected checkout.");
  const reported = new Set(workspace?.reportedRoots?.map(root => folderKey(root.path)).filter(root => root !== cwd));
  if (!workspace?.reportedRoots || reported.size !== savedRoots.length || savedRoots.some(root => !reported.has(folderKey(root))))
    throw new Error("The CLI did not confirm this chat's saved workspace roots.");
  if (!row.delegated && !row.resumeOf) return;
  const link = core.repos.delegation.get(row.sessionId);
  if (!link) throw new Error("This chat's delegation ended.");
  const permissionReport = await confirmedPermission(live);
  const parent = core.entry(link.parentId);
  const source = parent.live && !parent.live.needsRestart ? parent.live : undefined;
  const readback = source ? await confirmedPermission(source) : parent.summary.settings.permissionReport;
  return () => {
    if (core.repos.delegation.get(row.sessionId)?.parentId !== link.parentId) throw new Error("This chat's delegation ended.");
    const current = parent.live?.settings() ?? parent.summary.settings;
    const target = live.settings();
    requireDelegationPermission(registry.harness(core, parent.summary.harness), registry.harness(core, summary.harness),
      { ...current, permissionReport: current.permissionReport ?? readback },
      { ...target, extraRoots: savedRoots, permissionReport: target.permissionReport ?? permissionReport });
  };
}

export function reserveChildTurn(core: SessionCore, id: string) {
  const child = core.repos.delegation.get(id);
  return !child || core.delegation.childSlot(child.parentId, id, false);
}

export function delegationQueueChanged(core: SessionCore, id: string) {
  const entry = core.entry(id);
  core.notifyAll("session.queue.changed", { sessionId: id });
  if (!entry.summary.delegatedBy) return;
  const pending = core.repos.delegation.hasPending(id);
  if (pending !== !!entry.summary.delegationPending) core.updateSummary(entry, { delegationPending: pending || undefined }, false);
  const row = core.repos.delegation.get(id);
  if (row && !core.delegation.running(row, false)) core.delegation.wakeSiblings(row.parentId, id);
}
