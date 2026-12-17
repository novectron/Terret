import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { isAbsolute } from "node:path";
import { isObject } from "@terret/harness-api";
import type { NativeActiveWork } from "@terret/protocol";

const exec = promisify(execFile);
const nativeId = /^[a-z0-9][a-z0-9_-]*$/i;

export function claudeActiveRows(raw: unknown, actions: { attach: boolean; logs: boolean; stop: boolean }): NativeActiveWork[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap(row => {
    if (!isObject(row) || typeof row.cwd !== "string" || !isAbsolute(row.cwd)) return [];
    // The supervisor owns background jobs. Interactive terminals remain listed with their reported state.
    if (row.kind !== "background" && row.kind !== "interactive") return [];
    const background = row.kind === "background";
    const actionId = background && typeof row.id === "string" && nativeId.test(row.id) ? row.id : undefined;
    const identity = typeof row.sessionId === "string" && nativeId.test(row.sessionId) ? row.sessionId : actionId;
    const status = typeof row.state === "string" ? row.state : row.status;
    if (!identity || typeof status !== "string") return [];
    const detail = [background ? "Background session" : "Interactive session", row.waitingFor].filter(value => typeof value === "string").join(" · ");
    return [{ kind: "session", nativeId: identity, actionId, title: typeof row.name === "string" && row.name || identity,
      cwd: row.cwd, detail, status, working: status === "working" || status === "busy",
      attach: !!actionId && actions.attach, logs: !!actionId && actions.logs, stop: !!actionId && actions.stop && status !== "stopped" }];
  });
}

export class ClaudeActiveWork {
  private capabilities?: Promise<{ list: boolean; attach: boolean; logs: boolean; stop: boolean }>;
  private readonly file: string;
  private readonly prefix: string[];
  constructor(file: string, prefix: string[]) {
    this.file = file;
    this.prefix = prefix;
  }

  private async run(cwd: string, ...args: string[]) {
    try {
      const { stdout } = await exec(this.file, [...this.prefix, ...args], { cwd, windowsHide: true,
        timeout: 5000, maxBuffer: 2 * 1024 * 1024 });
      return stdout;
    } catch { throw new Error("Claude Code could not complete " + args[0] + "."); }
  }

  private probe(cwd: string) {
    return this.capabilities ??= this.discover(cwd).catch(error => {
      this.capabilities = undefined;
      throw error;
    });
  }

  private async discover(cwd: string) {
    const help = await this.run(cwd, "--help");
    const agents = /^\s+agents\s/m.test(help) ? await this.run(cwd, "agents", "--help") : "";
    return { list: /--json\b/.test(agents), attach: /^\s+attach\s/m.test(help),
      logs: /^\s+logs\s/m.test(help), stop: /^\s+stop(?:\||\s)/m.test(help) };
  }

  async list(cwd: string) {
    const actions = await this.probe(cwd);
    if (!actions.list) return [];
    return claudeActiveRows(JSON.parse(await this.run(cwd, "agents", "--json")), actions);
  }

  attach(work: NativeActiveWork) {
    if (work.attach && work.actionId && nativeId.test(work.actionId)) return { executable: this.file, args: [...this.prefix, "attach", work.actionId] };
  }

  async logs(work: NativeActiveWork, cwd: string) {
    if (!work.logs || !work.actionId || !nativeId.test(work.actionId)) throw new Error("Logs are unavailable for this Claude session.");
    return this.run(cwd, "logs", work.actionId);
  }

  async stop(work: NativeActiveWork, cwd: string) {
    if (!work.stop || !work.actionId || !nativeId.test(work.actionId)) throw new Error("This Claude session cannot be stopped here.");
    await this.run(cwd, "stop", work.actionId);
  }
}
