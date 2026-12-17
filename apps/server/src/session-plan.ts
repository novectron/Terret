import { isTeamMember } from "./session-membership.ts";
import { folderKey } from "@terret/platform";
import { startNativeTurn, stopGuard } from "./session-dispatch.ts";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { BusyError } from "@terret/harness-api";
import {
  type ResultOf,
  permissionDetails,
  type SessionSummary,
  type UserInput,
} from "@terret/protocol";
import { titleFrom } from "./session-title.ts";
import { storedLaunchSettings } from "./session-entry.ts";
import type { Entry, SessionCore } from "./session-core.ts";
import * as registry from "./harness-registry.ts";
import * as launch from "./launch-config.ts";
import * as creation from "./session-create.ts";

export type PlanDestination = Pick<SessionSummary, "cwd" | "settings" | "sharedWorktree"> & { mcpChoices: Record<string, boolean> };
export type PlanHandoff = { id: string; input: UserInput; context: Awaited<ReturnType<typeof planContext>> };

export async function implementPlan(core: SessionCore, sessionId: string, plan: string): Promise<ResultOf<"session.implementPlan">> {
  const source = core.entry(sessionId);
  const { summary } = source;
  if (isTeamMember(core, sessionId) || !registry.harness(core, summary.harness).capabilities.planMode)
    throw new Error("Implementing a plan in a new chat requires a solo planning session.");
  const origin = await planContext(core, source);
  const adapter = registry.harness(core, summary.harness);
  const settings = storedLaunchSettings(adapter, (await core.lifecycle.ensureLive(source)).settings());
  const planExit = adapter.leavePlan?.(settings, origin.permission) ?? settings;
  const destination = await creation.create(core, summary.projectId, summary.harness, {}, { destination: {
    cwd: origin.cwd, sharedWorktree: summary.worktree ?? summary.sharedWorktree,
    mcpChoices: origin.mcpChoices,
    settings: { ...planExit, planMode: false, transcriptCwd: undefined, permissionReport: undefined, extraRoots: origin.extraRoots },
  } });
  const child = core.entry(destination.id);
  const { generation } = stopGuard(core.repos, destination.id);
  const context = await planContext(core, child);
  const input: UserInput = [{ type: "text", text: "Implement the following plan.\n\n" + plan }];
  const differences: string[] = [];
  if (folderKey(origin.cwd) !== folderKey(context.cwd)) differences.push("Working folder changes from " + origin.cwd + " to " + context.cwd + ".");
  if (!isDeepStrictEqual(origin.workspace, context.workspace))
    differences.push("Folder grants change from " + origin.workspace.join(", ") + " to " + context.workspace.join(", ") + ".");
  if (!isDeepStrictEqual(origin.permission, context.permission)) {
    const describe = ({ permission, mode }: typeof context) => permission
      ? [permission.label, ...permissionDetails(permission)].join(" · ") : mode;
    differences.push("Permissions change from " + describe(origin) + " to " + describe(context) + ".");
  }
  if (!isDeepStrictEqual(origin.mcpChoices, context.mcpChoices))
    differences.push("MCP overrides change from " + JSON.stringify(origin.mcpChoices) + " to " + JSON.stringify(context.mcpChoices) + ".");
  const handoff = { id: randomUUID(), input, context };
  if (differences.length) {
    child.planHandoff = handoff;
    return { session: core.publicSummary(child), confirmation: { id: handoff.id, differences } };
  }
  await sendPlanHandoff(core, child, handoff, generation);
  return { session: core.publicSummary(child) };
}

export async function confirmPlanHandoff(core: SessionCore, sessionId: string, confirmationId: string) {
  const entry = core.entry(sessionId);
  const handoff = entry.planHandoff;
  if (!handoff || handoff.id !== confirmationId) throw new Error("This plan confirmation expired. Start the handoff again.");
  entry.planHandoff = undefined;
  await sendPlanHandoff(core, entry, handoff);
}

async function planContext(core: SessionCore, entry: Entry) {
  const live = await core.lifecycle.ensureLive(entry);
  const permission = await launch.confirmedPermission(live);
  const report = await live.readWorkspace?.();
  const settings = live.settings();
  const cwd = report?.cwd ?? live.handle().cwd;
  const extraRoots = settings.extraRoots ?? [];
  const workspace = [...new Set([...(report?.reportedRoots?.map(grant => grant.path) ?? []), ...extraRoots]
    .map(folderKey).filter(path => path !== folderKey(cwd)))].sort();
  return { cwd, extraRoots, workspace, permission, mode: settings.mode, launch: settings.launch,
    mcpChoices: core.repos.sessionSettings.mcpChoices(entry.summary.id) };
}

async function sendPlanHandoff(core: SessionCore, entry: Entry, handoff: PlanHandoff, generation = core.repos.sessions.stopGeneration(entry.summary.id)) {
  const id = entry.summary.id;
  if (entry.summary.archived || isTeamMember(core, id) || core.isBusy(entry) || core.turnQueue.hasReservedTurn(id)) throw new BusyError();
  await core.checkpoints.send(id, handoff.context.cwd, true, () => startNativeTurn(core, entry, generation, async (beforeDispatch, check) => {
    const current = await planContext(core, entry);
    if (!isDeepStrictEqual(current, handoff.context) || entry.summary.archived || isTeamMember(core, id) || core.isBusy(entry))
      throw new Error("The destination changed. Review its folders and permissions before sending the plan.");
    const live = entry.live!;
    check();
    core.updateSummary(entry, { title: titleFrom(handoff.input) }, true);
    return live.send(handoff.input, { beforeDispatch });
  }));
}
