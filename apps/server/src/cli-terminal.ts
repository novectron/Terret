import { isTeamMember } from "./session-membership.ts";
import { createHash } from "node:crypto";
import { basename, dirname, isAbsolute } from "node:path";
import { BusyError } from "@terret/harness-api";
import { nativeExecutable, setupExecutable, trustedFile, folderKey } from "@terret/platform";
import { CHATS_PROJECT_ID, ErrorCode, RpcError, type ParamsOf } from "@terret/protocol";
import { openNativeConsole } from "./native-console.ts";
import type { Entry, SessionCore } from "./session-core.ts";
import * as registry from "./harness-registry.ts";
import * as projects from "./projects.ts";
import * as transcript from "./session-transcript.ts";
import * as goals from "./session-goals.ts";
import * as launch from "./launch-config.ts";

export async function cliResumeCommand(core: SessionCore, sessionId: string, nativeId: string) {
  return (await confirmedResume(core, sessionId, nativeId)).preview;
}

async function confirmedResume(core: SessionCore, sessionId: string, nativeId: string) {
  const entry = core.entry(sessionId);
  const { summary, live } = entry;
  core.requireNativeHistory(sessionId);
  const permission = await live?.readPermission?.();
  const settings = live?.settings() ?? summary.settings;
  const launch = summary.nativeId === nativeId && registry.harness(core, summary.harness).resumeCommand?.(nativeId,
    { ...settings, permissionReport: permission ?? settings.permissionReport },
    { chat: summary.projectId === CHATS_PROJECT_ID, mcpChoices: core.repos.sessionSettings.mcpChoices(sessionId) });
  if (!launch) throw new Error("This conversation cannot be opened in the CLI.");
  if (process.platform === "win32" && !/\.exe$/i.test(launch.executable ?? ""))
    throw new Error("Terret could not find the native CLI executable to carry over this chat's settings.");
  const cwd = entry.summary.cwd;
  const [program, ...args] = launch.argv;
  const command = [launch.executable ?? program!, ...core.extraCliArgs(summary.harness), ...args];
  const policyVersion = createHash("sha256").update(JSON.stringify([sessionId, nativeId, cwd, command, launch.differences])).digest("hex");
  return { preview: { ...launch, cwd, policyVersion }, command };
}

async function requireCliFolder(core: SessionCore, owner: { harness: string; sessionId?: string }, cwd: string, userScope: boolean) {
  const saved = owner.sessionId ? core.entry(owner.sessionId).summary : undefined;
  if (saved?.harness === owner.harness && folderKey(saved.cwd) === folderKey(cwd)) return;
  if (userScope && folderKey(cwd) === folderKey(dirname(core.chatsDir))) return;
  await projects.requireAddedFolder(core, cwd);
}

function resolveCliCommand(core: SessionCore, harness: string, command: string[], allowHelper: boolean) {
  const [file, ...args] = command;
  const tool = basename(file!).replace(/\.(?:exe|cmd|bat|ps1)$/i, "").toLowerCase();
  const adapter = registry.harness(core, harness);
  const program = adapter.terminalCommands.interactive[0];
  const helper = allowHelper && (!program || tool !== basename(program).replace(/\.exe$/i, "").toLowerCase());
  const path = helper ? (isAbsolute(file!) ? trustedFile(file!) && file : setupExecutable(tool)) : adapter.cliExecutable?.();
  if (!path) throw new RpcError(ErrorCode.Conflict, "The executable is unavailable. Check the CLI setup.");
  return [path, ...args];
}

export async function terminalCommand(core: SessionCore, params: ParamsOf<"terminal.open">) {
  const { command, launch } = params;
  if (launch?.purpose === "conversation" || launch?.purpose === "script") return undefined;
  if (params.attachOnly || params.attachId) return command;
  if (launch?.purpose === "update") {
    const id = launch.owner.harness;
    await requireCliFolder(core, launch.owner, params.cwd, true);
    const adapter = registry.harness(core, id);
    core.probes.setupCache.delete(id);
    adapter.invalidateProbe?.();
    const current = await registry.probeHarness(core, id, true);
    const setup = current.setup;
    if (!current.installed || current.path !== launch.path || current.version !== launch.version || !setup?.command?.length)
      throw new RpcError(ErrorCode.Conflict, "The installation changed. Check the harness again.");
    if ([...core.entries.values()].some(e => e.summary.harness === id && (core.isBusy(e, "location") || core.isBusy(e, "schedule"))))
      throw new RpcError(ErrorCode.Conflict, "Wait for this harness to finish its work before updating.");
    core.probes.updates.delete(id);
    if (setup.executablePolicy !== "configured-cli") return setup.command;
    const executable = adapter.cliExecutable?.();
    if (!executable || executable !== current.path) throw new RpcError(ErrorCode.Conflict, "Check the configured CLI path again.");
    return [executable, ...core.extraCliArgs(id), ...setup.command.slice(1)];
  }
  if (launch?.purpose === "login") {
    await requireCliFolder(core, launch.owner, params.cwd, true);
    const login = registry.harness(core, launch.owner.harness).terminalLogin?.();
    if (!login) throw new RpcError(ErrorCode.Conflict, "Check the agent’s sign-in options again.");
    return login;
  }
  if (!command?.length) return command;
  if (launch) {
    await requireCliFolder(core, launch.owner, params.cwd, launch.purpose !== "interactive");
    return resolveCliCommand(core, launch.owner.harness, command, launch.purpose === "maintenance");
  }
  const tool = basename(command[0]!).replace(/\.(?:exe|cmd|bat|ps1)$/i, "").toLowerCase();
  if (tool !== "git" && tool !== "gh") return command;
  const path = nativeExecutable(tool);
  if (!path) throw new RpcError(ErrorCode.Conflict, "The executable is unavailable.");
  return [path, ...command.slice(1)];
}

export async function openNativeCli(core: SessionCore, request: ParamsOf<"cli.openNative">, refresh: (harness: string) => void, stopping: () => boolean) {
  if (request.purpose === "mcp-login") {
    const entry = core.entry(request.sessionId);
    const { harness, cwd } = entry.summary;
    const adapter = registry.harness(core, harness);
    const login = adapter.mcpLoginCommand?.(request.name);
    const command = resolveCliCommand(core, harness, [...adapter.terminalCommands.interactive, ...(login?.args ?? [])], false);
    try { await openNativeConsole(cwd, command, login?.note); }
    finally { refresh(harness); }
    if (!stopping()) await entry.live?.configuration?.mcpReconnect?.(request.name);
    return;
  }
  const { owner, cwd } = request;
  await requireCliFolder(core, owner, cwd, true);
  const adapter = registry.harness(core, owner.harness);
  const command = resolveCliCommand(core, owner.harness, request.command, request.purpose === "login");
  const note = request.purpose === "setup" ? adapter.terminalCommands.sandboxSetupNote : undefined;
  try { await openNativeConsole(cwd, command, note); }
  finally { refresh(owner.harness); }
}

/** Release the idle adapter so the next Terret turn resumes the CLI's saved history. */
export async function prepareCliResume(core: SessionCore, sessionId: string, nativeId: string, cwd: string, policyVersion: string) {
  const entry = core.entry(sessionId);
  core.requireNativeHistory(sessionId);
  if (isTeamMember(core, sessionId) || entry.summary.nativeId !== nativeId || !core.repos.items.hasAgentReply(sessionId))
    throw new RpcError(ErrorCode.Conflict, "This conversation cannot be opened in the CLI.");
  if (entry.view?.cliAttached || entry.starting || core.isBusy(entry, "turn")) throw new BusyError();
  return core.lifecycle.whileGoingOffline([entry], async () => {
    const { preview: current, command } = await confirmedResume(core, sessionId, nativeId);
    if (current.policyVersion !== policyVersion || folderKey(current.cwd) !== folderKey(cwd))
      throw new Error("The chat's workspace or permissions changed. Review them before opening the CLI.");
    setCliAttached(core, entry, true);
    if (entry.live) {
      try { await core.lifecycle.closeLive(entry); }
      catch (err) { setCliAttached(core, entry, false); throw err; }
      core.updateSummary(entry, { status: "idle" }, false);
    }
    return { cwd: current.cwd, command };
  });
}

/** A surviving worker still owns this conversation before the first window reconnects. */
export function restoreCliResume(core: SessionCore, sessionId: string, nativeId: string) {
  const entry = core.entries.get(sessionId);
  if (entry?.summary.nativeId === nativeId) setCliAttached(core, entry, true);
}

export async function catchUpAfterCli(core: SessionCore, sessionId: string, nativeId: string, stopping: () => boolean): Promise<void> {
  const entry = core.entries.get(sessionId);
  if (!entry || entry.summary.nativeId !== nativeId) return;
  setCliAttached(core, entry, false);
  if (!stopping() && entry.live && goals.canUseGoals(core, entry)) await entry.live.refreshGoal?.();
  const dormant = () => !stopping() && core.entries.get(sessionId) === entry && !entry.live && !entry.starting &&
    !entry.view?.cliAttached && !entry.historyAction && !entry.goingOffline && !entry.summary.nativeGone && entry.summary.nativeId === nativeId;
  if (!dormant()) return;
  const history = await launch.readCatchUp(core, entry, nativeId);
  if (dormant()) {
    launch.applyCatchUp(core, entry, nativeId, history);
    await goals.refreshDormantGoal(core, entry, nativeId, dormant);
  }
}

function setCliAttached(core: SessionCore, entry: Entry, inCli: boolean) {
  if (!!entry.view?.cliAttached === inCli) return;
  entry.view = { ...core.view(entry), cliAttached: inCli || undefined };
  transcript.sendMetadata(core, entry, { cliAttached: inCli });
}
