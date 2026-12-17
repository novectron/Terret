import { spawn } from "node:child_process";
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk/unstable";
import { killProcessTree, trackCli } from "@terret/platform";
import { redactToolTokens, type SessionConfig } from "@terret/harness-api";

export type Launch = { executable: string; args: string[]; env: NodeJS.ProcessEnv };
export type Client = {
  update(notification: acp.SessionNotification): void;
  permission(request: acp.RequestPermissionRequest, signal: AbortSignal): Promise<acp.RequestPermissionResponse>;
};

export class AcpError extends Error {}

export function diagnose(error: unknown): AcpError {
  if (error instanceof AcpError) return error;
  if (error instanceof acp.RequestError) {
    if (error.code === -32000) return new SignInRequired();
    if (error.code === -32002) return new AcpError("The agent cannot find that conversation.");
    return new AcpError(`The agent rejected the ACP request (${error.code}).`);
  }
  return new AcpError("The ACP connection failed. Check the CLI and its arguments.");
}

export class SignInRequired extends AcpError {
  constructor() { super("Sign in using the agent's own CLI."); }
}

export class Connection {
  private readonly rpc: acp.ClientConnection;
  private readonly stop: () => void;
  private ended = false;
  readonly closed: Promise<void>;
  init!: acp.InitializeResponse;
  auth?: acp.AuthStatusResponse;
  get capabilities() { return this.init.agentCapabilities ?? {}; }
  get disconnected() { return this.ended || this.rpc.signal.aborted; }
  get signal() { return this.rpc.signal; }

  constructor(launch: Launch, config: SessionConfig, client?: Client) {
    const child = spawn(launch.executable, launch.args, {
      cwd: config.cwd, env: launch.env, shell: false, windowsHide: true,
      detached: process.platform !== "win32", stdio: ["pipe", "pipe", "ignore"],
    });
    trackCli(child);
    const app = acp.client()
      .onNotification("session/update", ({ params }) => client?.update(redactToolTokens(config, params)))
      .onRequest("session/request_permission", ({ params, signal }) =>
        client?.permission(redactToolTokens(config, params), signal) ?? { outcome: { outcome: "cancelled" } });
    this.rpc = app.connect(acp.ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout)));
    this.stop = () => {
      if (child.exitCode === null && child.signalCode === null) killProcessTree(child.pid);
      child.stdin.destroy();
      child.stdout.destroy();
    };
    child.once("error", () => this.close());
    child.stdin.on("error", () => this.close());
    child.once("exit", () => this.close());
    const exited = new Promise<void>(resolve => child.once("close", () => resolve()));
    this.closed = this.rpc.closed.then(() => this.close(), () => this.close()).then(() => exited);
  }

  async initialize() {
    const clientCapabilities = { fs: { readTextFile: false, writeTextFile: false }, terminal: false, auth: { terminal: true },
      session: { configOptions: { boolean: {} }, notices: {} } };
    this.init = await this.request("initialize", { protocolVersion: 1, clientCapabilities });
    if (this.init.protocolVersion !== 1) throw new AcpError("The agent does not support ACP version 1.");
    if (this.capabilities.auth?.status) this.auth = await this.request("auth/status", {});
  }

  request<M extends acp.AgentRequestMethod>(method: M, params: acp.AgentRequestParamsByMethod[M], timeout = 15_000) {
    const timer = setTimeout(() => this.close(), timeout);
    return this.rpc.agent.request(method, params).finally(() => clearTimeout(timer));
  }

  prompt(params: acp.PromptRequest) { return this.rpc.agent.request("session/prompt", params); }
  cancel(sessionId: string) { return this.rpc.agent.notify("session/cancel", { sessionId }); }

  close() {
    if (this.ended) return;
    this.ended = true;
    this.rpc.close();
    this.stop();
  }
}
