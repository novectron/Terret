import metadata from "../../../package.json" with { type: "json" };
import { CodexRpc, ProcessTransport, type LineTransport, type ServerRequestHandler } from "./rpc.ts";
import type { ServerNotification, InitializeResponse } from "./generated/protocol.ts";
import type { CodexLaunch } from "./resolve.ts";
import type { ToolServer } from "@terret/harness-api";

export const CLIENT_INFO = { name: "terret", title: "Terret", version: metadata.version } as const;

/**
 * Notifications we never use. Suppressing them at the source saves parsing
 * (raw responses and realtime audio can be large). Per-turn diffs come from our Git checkpoints.
 */
const OPT_OUT = [
  "turn/diff/updated",
  "rawResponseItem/completed",
  "rawResponse/completed",
  "thread/realtime/outputAudio/delta",
  "thread/realtime/transcript/delta",
];

export type CodexConnection = { rpc: CodexRpc; init: InitializeResponse };

/** The session has one app-server connection and one in-flight open or resume. */
export class SessionConnection {
  current?: CodexConnection;
  closed = false;
  private opening?: Promise<void>;

  private readonly handlers: {
    attach: () => void;
    notify: (frame: ServerNotification) => void;
    request: ServerRequestHandler;
    disconnect: (connection: CodexConnection) => void;
  };

  constructor(handlers: SessionConnection["handlers"]) {
    this.handlers = handlers;
  }

  get ready() { return !this.closed && !!this.current && !this.current.rpc.closed && !this.opening; }

  ensure(create: () => Promise<CodexConnection>, launch: (connection: CodexConnection) => Promise<void>) {
    if (this.ready) return;
    return this.opening ??= this.open(create, launch).finally(() => { this.opening = undefined; });
  }

  private async open(create: () => Promise<CodexConnection>, launch: (connection: CodexConnection) => Promise<void>) {
    this.assertOpen();
    const connection = await create();
    const { rpc } = connection;
    try {
      this.assertOpen();
      this.current = connection;
      this.handlers.attach();
      rpc.onServerNotification(frame => {
        if (this.current === connection && !this.closed && !rpc.closed) this.handlers.notify(frame);
      });
      rpc.onRequest((method, params, id) => this.current === connection && !this.closed
        ? this.handlers.request(method, params, id) : Promise.reject(new Error("Codex session disconnected.")));
      rpc.onClose(() => {
        if (!this.closed && this.current === connection) this.handlers.disconnect(connection);
      });
      await launch(connection);
      this.assertOpen();
      if (rpc.closed) throw new Error("Codex disconnected while opening the thread.");
    } catch (error) {
      await rpc.close();
      throw error;
    }
  }

  async close(cleanUp: () => void) {
    if (this.closed) return;
    this.closed = true;
    cleanUp();
    await this.current?.rpc.close();
    await this.opening?.catch(() => {});
  }

  assertOpen() {
    if (this.closed) throw new Error("Session is closed");
  }
}

/** Opens a transport (a real process in production, an in-memory fake in tests). */
export type Connector = () => LineTransport;

type HttpConfig = Pick<Extract<ToolServer, { kind: "http" }>, "name" | "url" | "tokenEnvVar" | "preapprovedTools">;

/** The shell exclusion is one array override, even when several servers supply tokens. */
export function httpMcpServerArgs(servers: HttpConfig[], existingExcludes: string[] = []): string[] {
  const args: string[] = [];
  const excluded = new Set(existingExcludes);
  for (const server of servers) {
    if (!/^[\w-]+$/.test(server.name)) throw new Error("Expected an MCP server name containing only letters, digits, underscores or hyphens");
    args.push("-c", `mcp_servers.${server.name}.url=${JSON.stringify(server.url)}`,
      "-c", `mcp_servers.${server.name}.bearer_token_env_var=${JSON.stringify(server.tokenEnvVar)}`);
    for (const tool of server.preapprovedTools ?? []) {
      args.push("-c", `mcp_servers.${server.name}.tools.${tool}.approval_mode="approve"`);
    }
    excluded.add(server.tokenEnvVar);
  }
  if (servers.length) args.push("-c", `shell_environment_policy.exclude=${JSON.stringify([...excluded])}`);
  return args;
}

export function processConnector(launch: CodexLaunch, extraArgs: string[] = [], extraEnv?: Record<string, string>, globalArgs: string[] = []): Connector {
  // Unsubscribed threads unload at once, so another app-server (a fork's) can
  // resume them; otherwise this process stays their writer for a while.
  const args = [...globalArgs, "app-server", "-c", "thread_unload_delay_secs=0", ...extraArgs];
  return () =>
    new ProcessTransport(launch.file, args, {
      env: { ...process.env, ...launch.env, ...extraEnv },
    });
}

export async function connect(connector: Connector, log?: (msg: string) => void, signal?: AbortSignal): Promise<CodexConnection> {
  const transport = connector();
  const rpc = new CodexRpc(transport, (m) => log?.(m));
  rpc.onServerNotification(n => {
    if (n.method !== "deprecationNotice") return;
    const notice = n.params;
    log?.(`Codex deprecation: ${notice.summary}${notice.details ? "\n" + notice.details : ""}`);
  });
  try {
    const init = await rpc.call("initialize", {
      clientInfo: CLIENT_INFO,
      capabilities: {
        experimentalApi: true,
        requestAttestation: false,
        optOutNotificationMethods: OPT_OUT,
      },
    }, signal);
    rpc.notify("initialized");
    return { rpc, init };
  } catch (err) {
    void rpc.close();
    throw new Error(`Could not start codex app-server: ${err instanceof Error ? err.message : String(err)}`);
  }
}
