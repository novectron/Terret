import { acpMcp } from "../mcp.ts";
import { join as joinPath } from "node:path";
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { promisify } from "node:util";
import type * as acp from "@agentclientprotocol/sdk/unstable";
import { isObject, wingetRoute, type Harness, type UpdateProvider, type UpdateSource } from "@terret/harness-api";
import type { CommandOption, HarnessProbe } from "@terret/protocol";
import { AcpError, SignInRequired, type Connection } from "../connection.ts";
import type { Tool } from "../events.ts";
import { AcpHarness } from "../harness.ts";
import { antigravityTool, editChange, unfinished } from "./tools.ts";

const builtins = new Set(["goal", "compact", "schedule", "browser", "plan", "grill-me", "teamwork", "learn", "boost"]);
const entitlement = "This Google account needs an eligible Antigravity subscription.";

// Read only the version from the manifest used by Google's Windows CLI installer.
const release: UpdateSource = {
  kind: "json",
  url: "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/windows_amd64.json",
  parse: value => isObject(value) && typeof value.version === "string" ? value.version : undefined,
};

async function inspect(path: string, args: string[]) {
  const { stdout, stderr } = await promisify(execFile)(path, args, { cwd: homedir(), windowsHide: true, timeout: 5000 });
  return stdout + stderr;
}

async function cliVersion(path: string) {
  const banner = await inspect(path, ["--version"]).catch(() => "");
  return /\b\d+\.\d+\.\d+(?:-[\w.-]+)?\b/.exec(banner)?.[0] ?? null;
}

export class AntigravityHarness extends AcpHarness {
  readonly testedVersion = "1.6.0";
  readonly installInstructionsUrl = "https://antigravity.google/docs/getting-started?tab=cli";
  readonly updates: UpdateProvider = {
    probe: async tool => {
      const path = this.cliExecutable();
      if (!path) return;
      const version = await cliVersion(path);
      const winget = await wingetRoute(path, "Google.AntigravityCLI", "agy", tool, this.installInstructionsUrl);
      if (winget) return { path, version, ...winget };
      const help = await inspect(path, ["--help"]).catch(() => "");
      if (/^\s*update\s+\S/m.test(help))
        return { path, version, source: release, route: "self", action: { command: ["agy", "update"], executablePolicy: "configured-cli" } };
      return { path, version, source: release, route: "manual", action: { updateUrl: this.installInstructionsUrl } };
    },
  };
  override readonly terminalCommands: Harness["terminalCommands"] = {
    login: ["agy", "acp", "--login"], interactive: ["agy"], loginExecutablePolicy: "configured-cli",
  };

  constructor() {
    super("antigravity", { displayName: "Antigravity", command: "agy", args: ["acp"], env: {}, enabled: true });
    this.capabilities.steer = true;
    this.configuration = acpMcp(project => [
      { file: joinPath(homedir(), ".gemini", "config", "mcp_config.json"), scope: "user" },
      ...project ? [{ file: joinPath(project, ".agents", "mcp_config.json"), scope: "project" as const }] : [],
    ], "serverUrl");
    this.capabilities.presentation!.mcp = { transports: ["http", "stdio"] };
  }

  protected override async inspectInstallation(probe: HarnessProbe) {
    if (!probe.path) throw new AcpError("Install the Antigravity CLI to use this agent.");
    probe.version = await cliVersion(probe.path);
    const help = await inspect(probe.path, ["acp", "--help"]).catch(() => "");
    if (!/--login\b/.test(help)) throw new AcpError("Update Antigravity to a version with ACP terminal sign-in.");
  }

  protected override async readiness(connection: Connection, probe: HarnessProbe) {
    // 1.5.27 persists even closed sessions. Leave auth unknown without a read-only check.
    if (probe.auth.state === "unknown" && connection.capabilities.sessionCapabilities?.options)
      await connection.request("session/options", { cwd: homedir() });
    return probe;
  }

  protected override diagnose(error: unknown) {
    if (error instanceof Error) {
      if (/SUBSCRIPTION_REQUIRED|eligible subscription/i.test(error.message)) return new AcpError(entitlement);
      if (/authentication required|not (?:signed|logged) in|please (?:log|sign) in|--login/i.test(error.message))
        return new SignInRequired();
    }
    return super.diagnose(error);
  }

  protected override nativeInstructions(init: acp.InitializeResponse, text: string) {
    const extension = init.agentCapabilities?._meta?.antigravity;
    if (isObject(extension) && isObject(extension.systemPrompt) && extension.systemPrompt.append === true)
      return { _meta: { antigravity: { systemPrompt: { append: text } } } };
    return super.nativeInstructions(init, text);
  }

  protected override normalizeOptions(response: acp.SessionOptionsResponse): acp.SessionConfigOption[] {
    return super.normalizeOptions(response).map(option => {
      if (option.type !== "select" || option.category) return option;
      return option.id === "model" || option.id === "thought_level" ? { ...option, category: option.id } : option;
    });
  }

  protected override normalizeCommand(command: acp.AvailableCommand): CommandOption {
    return { ...super.normalizeCommand(command), kind: builtins.has(command.name) ? "command" : "skill" };
  }

  protected override normalizeTool(call: acp.ToolCallUpdate, item: Tool) { return antigravityTool(call, item); }
  protected override normalizeDiff(diff: acp.Diff, call: acp.ToolCallUpdate) { return editChange(diff, call); }
  protected override get replayQuietMs() { return 200; }
  protected override deferCompletion(calls: readonly acp.ToolCallUpdate[]) { return calls.some(unfinished) ? 3000 : 0; }

  protected override completionError(response: acp.PromptResponse, lastMessage: string) {
    if (response.stopReason !== "end_turn") return;
    const failure = /(?:^(?:⚠\uFE0F? )?|\n⚠\uFE0F? )((?:agent executor error|failed to construct executor): [^\r\n]+)\n?$/.exec(lastMessage)?.[1];
    return failure?.includes("SUBSCRIPTION_REQUIRED") ? entitlement : failure;
  }
}
