import { createHash } from "node:crypto";
import type { UpdateInstallation } from "@terret/harness-api";
import { ErrorCode, RpcError, UpdatePreflight } from "@terret/protocol";
import type { Entry, SessionCore } from "../session-core.ts";
import { teamMember } from "../session-membership.ts";

function busyForUpdate(core: SessionCore, entry: Entry, id: string) {
  return entry.summary.harness === id && (core.isBusy(entry, "location") || core.isBusy(entry, "schedule"));
}

export function preflight(core: SessionCore, target: string, installation?: UpdateInstallation) {
  const action = installation?.action;
  if (!installation || !action?.command?.length)
    throw new RpcError(ErrorCode.Conflict, "This installation has no CLI update command.");
  const work: UpdatePreflight["work"] = [];
  for (const entry of core.entries.values()) {
    if (!busyForUpdate(core, entry, target)) continue;
    const { id: sessionId, title } = entry.summary;
    const member = teamMember(core, sessionId);
    const team = member && core.repos.teams.getTeam(member.teamId);
    work.push({ sessionId, title, team: member && team ?
      { id: team.id, name: team.name, displayName: member.displayName } : undefined });
  }
  const { path, version, route, source } = installation;
  // Keep helper paths and configured arguments server-side while identifying the exact launch.
  const selection = createHash("sha256").update(JSON.stringify([
    target, path, version, route, action.command, action.executablePolicy, source, core.extraCliArgs(target),
  ])).digest("hex");
  return { preview: UpdatePreflight.parse({ target, path, version, selection, work }), action };
}
