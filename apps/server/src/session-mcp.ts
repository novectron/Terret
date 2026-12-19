import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { renderToolResult, type ToolResult } from "@terret/acf-agent";
import type { Harness, ToolDefinition, ToolResponse, ToolServer } from "@terret/harness-api";
import { TerretGuideParams, PROPOSE_TEAM, ProposeTeamParams, type HarnessId, type McpServer as McpServerInfo } from "@terret/protocol";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { delegationCatalog, type DelegationTool } from "./delegation-guide.ts";
import { terretGuide } from "./fabric/guide.ts";
import { browserToolNames } from "./browser-tools.ts";
import { TEAM_SUGGESTION_DESCRIPTION } from "./fabric/team-suggestion.ts";

type Propose = (args: ProposeTeamParams) => ToolResult;
type Delegate = (name: DelegationTool, args: unknown, current: () => boolean) => Promise<ToolResult>;

export const TERRET_SERVER_NAME = "terret";
const MCP_PATH = "/terret/mcp";
const GUIDE = "terret_guide";
const DESCRIPTION = "Read a guide to Terret integrations and list available topics.";
const delegateTools = Object.entries(delegationCatalog) as [DelegationTool, typeof delegationCatalog[DelegationTool]][];
const mcpResult = (result: ToolResult) => ({ content: [{ type: "text" as const, text: result.content }], isError: result.isError });

export interface TerretToolServers {
  sharedTools?: (id: string, current: () => boolean) => ToolDefinition[];
  forSession(sessionId: string, harness: HarnessId): ToolServer[];
  revoke?(sessionId: string): void;
}

export type TeamToolContribution = {
  shared(): boolean;
  current(): boolean;
  tools(isCurrent: () => boolean): ToolDefinition[];
};

function httpInvocationId(meta: Record<string, unknown> | undefined, key?: string): string | undefined {
  const value = key && meta?.[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function guideFor(args: TerretGuideParams, tools: ToolDefinition[], team?: TeamToolContribution, propose?: Propose, delegation = false) {
  const scope = !propose && team?.current() ? { shared: team.shared() } : undefined;
  const memory = tools.some(t => t.name === "read_memory") ? tools.some(t => t.name === "save_memory") ? "write" : "read" : undefined;
  return terretGuide(args, scope, !!propose, !scope && delegation, memory, tools.some(t => t.name === "browser_tabs"));
}

function proposalResult(callback: Propose | undefined, args: ProposeTeamParams) {
  const result = callback?.(args) ?? { isError: true, content: "This tool binding has ended." };
  return { content: [{ type: "text" as const, text: result.content }], isError: result.isError };
}

export class TerretMcpServer implements TerretToolServers {
  teamTools?: (sessionId: string) => TeamToolContribution | undefined;
  sharedTools?: (id: string, current: () => boolean) => ToolDefinition[];
  soloTools?: (id: string, current: () => boolean) => ToolDefinition[];
  sessionProposal?: (sessionId: string) => Propose | undefined;
  sessionDelegation?: (sessionId: string) => Delegate | undefined;
  private readonly sessionByToken = new Map<string, { id: string; invocationIdKey?: string; tools: ToolDefinition[]; team?: TeamToolContribution; propose?: Propose; delegate?: Delegate }>();
  private readonly sdkBindings = new Map<string, TeamToolContribution | Propose>();
  private readonly sdkSessionTokens = new Map<string, string>();
  private readonly http = createServer((req, res) => {
    void this.handle(req, res).catch(() => {
      if (res.headersSent) res.destroy();
      else res.writeHead(500).end();
    });
  });

  private readonly harness: (id: HarnessId) => Pick<Harness, "toolTransport" | "mcpInvocationIdKey"> | undefined;

  constructor(harness: (id: HarnessId) => Pick<Harness, "toolTransport" | "mcpInvocationIdKey"> | undefined) {
    this.harness = harness;
  }

  async start(): Promise<void> {
    // Node closes idle keep-alive sockets after 5 s, but Codex's HTTP client pools them far
    // longer. A call made just as Node closed the pooled socket failed with "error sending
    // request". Leave idle sockets to the client; close() ends them all anyway.
    this.http.keepAliveTimeout = 0;
    await new Promise<void>((resolve, reject) => {
      this.http.once("error", reject);
      this.http.listen(0, "127.0.0.1", () => {
        this.http.off("error", reject);
        resolve();
      });
    });
  }

  async close(): Promise<void> {
    this.sessionByToken.clear();
    this.sdkBindings.clear();
    this.sdkSessionTokens.clear();
    await new Promise<void>(resolve => {
      this.http.close(() => resolve());
      this.http.closeAllConnections();
    });
  }

  forSession(sessionId: string, harness: HarnessId): ToolServer[] {
    const name = TERRET_SERVER_NAME;
    this.revoke(sessionId);
    let team = this.teamTools?.(sessionId);
    const propose = team ? undefined : this.sessionProposal?.(sessionId);
    const delegate = team ? undefined : this.sessionDelegation?.(sessionId);
    // The guide only returns Terret's help text, so a read-only chat never needs to approve it (live finding).
    const preapprovedTools = [GUIDE, ...(propose ? [PROPOSE_TEAM] : []), ...(delegate ? delegateTools.map(([name]) => name) : [])];
    // Browser actions require a separate revocable site grant in the desktop.
    const preapproved = { preapprovedTools };
    const adapter = this.harness(harness);
    const transport = adapter?.toolTransport;
    if (typeof transport === "function") {
      const token = randomBytes(32).toString("base64url");
      this.sdkSessionTokens.set(sessionId, token);
      // SDK callbacks carry their own session credential without exposing it in tool arguments.
      const current = () => this.sdkSessionTokens.get(sessionId) === token;
      let teamCurrent: (() => boolean) | undefined;
      if (team) {
        const binding = team;
        this.sdkBindings.set(sessionId, binding);
        teamCurrent = () => this.sdkBindings.get(sessionId) === binding && binding.current();
        team = { ...binding, current: teamCurrent };
      }
      const definitions: ToolDefinition[] = [{ name: GUIDE, description: DESCRIPTION, schema: TerretGuideParams, eager: true,
        invoke: args => guideFor(args as TerretGuideParams, current() ? definitions : [], team, this.sdkBindings.get(sessionId) === propose ? propose : undefined, !!delegate && current()) as ToolResponse }];
      if (team && teamCurrent) definitions.push(...team.tools(teamCurrent));
      if (propose) {
        this.sdkBindings.set(sessionId, propose);
        definitions.push({ name: PROPOSE_TEAM, description: TEAM_SUGGESTION_DESCRIPTION, schema: ProposeTeamParams, eager: true,
          invoke: args => proposalResult(this.sdkBindings.get(sessionId) === propose ? propose : undefined, args as ProposeTeamParams) });
      }
      if (delegate) for (const [name, { description, schema }] of delegateTools) definitions.push({
        name, description, schema, strict: true, eager: name === "delegate_task",
        invoke: async args => mcpResult(await delegate(name, args, current)),
      });
      definitions.push(...this.sharedTools?.(sessionId, teamCurrent ?? current) ?? []);
      preapprovedTools.push(...definitions.filter(tool => browserToolNames.includes(tool.name)).map(tool => tool.name));
      if (!team) definitions.push(...this.soloTools?.(sessionId, current) ?? []);
      const instance = transport(name, definitions);
      return [{ kind: "sdk", name, ...preapproved, instance }];
    }
    if (transport !== "http") return [];
    const address = this.http.address();
    if (!address || typeof address === "string") throw new Error("Terret MCP endpoint is not listening");
    const token = randomBytes(32).toString("base64url");
    const current = () => this.sessionByToken.has(token) && (!team || team.current());
    const tools = this.sharedTools?.(sessionId, current) ?? [];
    preapprovedTools.push(...tools.filter(tool => browserToolNames.includes(tool.name)).map(tool => tool.name));
    if (!team) tools.push(...this.soloTools?.(sessionId, current) ?? []);
    this.sessionByToken.set(token, { id: sessionId, tools, invocationIdKey: adapter?.mcpInvocationIdKey, team, propose, delegate });
    return [{
      kind: "http", name, url: `http://127.0.0.1:${address.port}${MCP_PATH}`, tokenEnvVar: "TERRET_MCP_TOKEN", token, ...preapproved,
      revoke: () => { this.sessionByToken.delete(token); },
    }];
  }

  revoke(sessionId: string): void {
    this.sdkBindings.delete(sessionId);
    this.sdkSessionTokens.delete(sessionId);
    for (const [token, owner] of this.sessionByToken) {
      if (owner.id === sessionId) {
        this.sessionByToken.delete(token);
        return;
      }
    }
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.url !== MCP_PATH) {
      res.writeHead(404).end();
      return;
    }
    const token = /^Bearer (\S+)$/i.exec(req.headers.authorization ?? "")?.[1];
    const owner = token && this.sessionByToken.get(token);
    if (!owner) {
      res.writeHead(401, { "WWW-Authenticate": "Bearer" }).end();
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405, { Allow: "POST" }).end();
      return;
    }
    // A request owns its transport, so simultaneous sessions never share a handler or identity.
    const server = new McpServer({ name: TERRET_SERVER_NAME, version: "1.0.0" });
    const { team, propose, delegate } = owner;
    const current = () => this.sessionByToken.get(token) === owner;
    server.registerTool(GUIDE, { description: DESCRIPTION, inputSchema: TerretGuideParams }, args => guideFor(args, current() ? owner.tools : [], team, propose, !!delegate && current()));
    if (delegate) for (const [name, { description, schema }] of delegateTools) {
      server.registerTool(name, { description, inputSchema: schema }, async (args: unknown) => mcpResult(await delegate(name, args, current)));
    }
    if (propose) server.registerTool(PROPOSE_TEAM, { description: TEAM_SUGGESTION_DESCRIPTION, inputSchema: ProposeTeamParams }, args =>
      proposalResult(token && this.sessionByToken.get(token) === owner ? propose : undefined, args));
    for (const tool of owner.tools) server.registerTool(tool.name, { description: tool.description, inputSchema: tool.schema },
      (args: unknown) => tool.invoke(args));
    if (team?.current()) for (const t of team.tools(() => current() && team.current())) {
      server.registerTool(t.name, { description: t.description, inputSchema: t.schema },
        (args: unknown, extra) => t.invoke(args, { invocationId: httpInvocationId(extra._meta, owner.invocationIdKey) }));
    }
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res);
    } finally {
      await server.close();
    }
  }
}

/** A launch override can hide the runtime row entirely. Keep a way back to the CLI default. */
export function sessionMcpStatus(servers: McpServerInfo[], launched: Map<string, boolean> | undefined,
  choices: Record<string, boolean>, defaults?: ReadonlyMap<string, boolean>, restartQueued?: boolean): McpServerInfo[] {
  const rows = [...servers];
  for (const [name, enabled] of launched ?? []) {
    if (!enabled && (!defaults || defaults.has(name)) && !rows.some(row => row.name === name)) {
      rows.push({ name, enabled, status: "disabled", detail: null, tools: null, canSignIn: false });
    }
  }
  return rows.map(row => {
    if (row.name === TERRET_SERVER_NAME || (defaults && !defaults.has(row.name))) return { ...row, enabled: undefined };
    if (row.enabled === undefined) return row;
    const native = defaults?.get(row.name) ?? true;
    const applied = launched?.get(row.name) ?? (row.status === "unknown" ? native : row.enabled);
    const enabled = Object.hasOwn(choices, row.name) ? choices[row.name]! : native;
    return { ...row, enabled, pendingRestart: enabled !== applied, restartQueued };
  });
}
