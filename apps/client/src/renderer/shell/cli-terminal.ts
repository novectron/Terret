import type { ParamsOf, CliSettings, HarnessInfo, HarnessProbe, SessionSummary, Settings } from "@terret/protocol";
import { checkedArgs, commandArgs } from "./cli-command.ts";
import { useConnection } from "../state/connection.ts";
import { trustFolder } from "../state/folder-trust.ts";
import { draftStore } from "../state/composer-drafts.ts";
import { useWorkspace } from "../state/workspace.ts";
import { terminalScope } from "../state/terminal-layout.ts";
import { useUi } from "../state/ui.ts";

function cliSettings(settings: Settings | undefined, id: string) {
  return settings?.agents[id];
}

/** Use the saved override immediately, even while its new status probe is running. */
export function cliCommand(argv: string[], path?: string | null, id = argv[0] ?? ""): string[] {
  return commandArgs(argv, cliSettings(useConnection.getState().settings, id), path);
}

export function maintenanceCommand(harness: HarnessInfo, probe: HarnessProbe, cli = cliSettings(useConnection.getState().settings, harness.id)) {
  const argv = probe.setup?.command;
  if (!argv?.length) return;
  return probe.setup?.executablePolicy === "configured-cli" ? checkedArgs(argv, cli, probe.path) : argv;
}

/** Only an explicit action starts the process. The panel attaches to its result. */
export async function openInCli(action: { key: string; cwd: string; command?: string[]; title: string; note?: string; launch: Exclude<NonNullable<ParamsOf<"terminal.open">["launch"]>, { purpose: "script" }> }) {
  const client = useConnection.getState().client;
  if (!client) throw new Error("Connect to the server to open a terminal.");
  const { projectId } = draftStore.getState().launch;
  const { selectedSessionId } = useWorkspace.getState();
  const scope = terminalScope(action.launch.owner.sessionId ?? selectedSessionId, projectId);
  const { key, cwd, command, title, note, launch } = action;
  const launchId = crypto.randomUUID();
  const { terminalId } = await client.request("terminal.open", { key, cwd, ...(command ? { command } : {}), launch, launchId, cols: 90, rows: 24 });
  useUi.getState().openTerminal(scope, { key, title, cwd, note, terminalId, launchId, attachOnly: true });
}

export function openMaintenance(harness: HarnessInfo, probe: HarnessProbe, cwd: string, cli?: CliSettings, sessionId?: string) {
  const command = maintenanceCommand(harness, probe, cli);
  if (!command) return;
  const owner = { harness: harness.id, sessionId };
  if (probe.installed) return openInCli({ key: "update:" + harness.id, cwd, title: "Update " + harness.displayName,
    launch: { purpose: "update", owner, path: probe.path, version: probe.version } });
  return openInCli({ key: "install:" + harness.id, cwd, title: "Install " + harness.displayName, command, launch: { purpose: "maintenance", owner } });
}

function openNative(params: ParamsOf<"cli.openNative">) {
  const client = useConnection.getState().client;
  if (!client) throw new Error("Connect to the server to open the CLI.");
  return client.request("cli.openNative", params);
}

export function openSignIn(harness: HarnessInfo, cwd: string, cli = cliSettings(useConnection.getState().settings, harness.id),
  path = useWorkspace.getState().probes[harness.id]?.path, sessionId?: string) {
  const { login, loginExecutablePolicy } = harness.terminalCommands;
  if (!login.length) return openInCli({ key: "login:" + harness.id, title: "Sign in to " + harness.displayName, cwd,
    launch: { purpose: "login", owner: { harness: harness.id, sessionId } } });
  const command = loginExecutablePolicy === "configured-cli" ? checkedArgs(login, cli, path) : login;
  return openInCli({ key: "login:" + harness.id, title: "Sign in to " + harness.displayName, cwd, command,
    launch: { purpose: "maintenance", owner: { harness: harness.id, sessionId } } });
}

export async function openSandboxSetup(harness: HarnessInfo, cwd: string, draft: boolean, sessionId?: string) {
  if (draft) {
    const client = useConnection.getState().client;
    if (!client) throw new Error("Connect to the server to open a terminal.");
    const { projectId } = draftStore.getState().launch;
    const current = () => useWorkspace.getState().selectedSessionId === null && draftStore.getState().launch.projectId === projectId;
    if (!await trustFolder(client, cwd, current)) return;
  }
  return openNative({ purpose: "setup", owner: { harness: harness.id, sessionId }, cwd,
    command: cliCommand(harness.terminalCommands.interactive, useWorkspace.getState().probes[harness.id]?.path, harness.id) });
}

export async function openConfigurationCli(harness: string, cwd: string, sessionId?: string, note?: string) {
  const { harnesses, probes } = useWorkspace.getState();
  const info = harnesses.find(item => item.id === harness);
  if (!info) throw new Error("The CLI is unavailable.");
  await openInCli({ key: "configuration:" + harness + ":" + cwd, cwd, title: info.displayName, note,
    launch: { purpose: "configuration", owner: { harness, sessionId } },
    command: cliCommand(info.terminalCommands.interactive, probes[harness]?.path, harness) });
}

export const conversationNote = "Write in one place at a time. Close the CLI before continuing in Terret.";

export function canOpenConversation(session: SessionSummary, hasReply: boolean) {
  return hasReply && !!session.nativeId && !session.nativeGone && !session.teamMember && !session.team
    && !!useWorkspace.getState().harnesses.find(h => h.id === session.harness)?.capabilities.resumeInTerminal;
}

export async function openConversation(session: SessionSummary, hasReply: boolean) {
  if (!canOpenConversation(session, hasReply) || !session.nativeId) return;
  const client = useConnection.getState().client;
  if (!client) throw new Error("Connect to the server to open a terminal.");
  const { cwd, differences, policyVersion } = await client.request("session.cliResumeCommand", { sessionId: session.id, nativeId: session.nativeId });
  const open = () => openInCli({ key: `resume:${session.id}`, cwd, title: session.title, note: conversationNote,
    launch: { purpose: "conversation", owner: { sessionId: session.id }, nativeId: session.nativeId!, policyVersion } });
  if (differences.length) return { cwd, differences, open };
  await open();
}
