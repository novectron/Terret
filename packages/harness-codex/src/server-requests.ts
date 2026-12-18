import { randomUUID } from "node:crypto";
import { validateMcpResponse, type ApprovalChoice, type Item, type PendingRequest, type QuestionItem, type RequestResponse } from "@terret/protocol";
import type { HarnessEvent } from "@terret/harness-api";
import type { ServerRequest, CommandExecutionRequestApprovalResponse, FileChangeRequestApprovalResponse,
  McpServerElicitationRequestResponse, PermissionsRequestApprovalResponse, ToolRequestUserInputResponse,
  CommandExecutionApprovalDecision, FileChangeApprovalDecision } from "./generated/protocol.ts";
import { implementationRequest, planRequest } from "./plans.ts";
import type { LiveItems } from "./live-items.ts";
import { commandDisplay, questionItem } from "./mapping.ts";

type RequestParams<M extends ServerRequest["method"]> = Extract<ServerRequest, { method: M }>["params"];
type McpServerElicitationRequestParams = RequestParams<"mcpServer/elicitation/request">;

type Option<D = CommandExecutionApprovalDecision> = ApprovalChoice & { native: D };
type PlanResponse = { decision: "accept" | "decline" };
type NativeResponse = CommandExecutionRequestApprovalResponse | FileChangeRequestApprovalResponse | McpServerElicitationRequestResponse |
  PermissionsRequestApprovalResponse | ToolRequestUserInputResponse | PlanResponse;

const basic = {
  accept: { id: "allow", label: "Accept once" },
  acceptForSession: { id: "allow_session", label: "Accept for this session" },
  decline: { id: "deny", label: "Decline" },
  cancel: { id: "cancel", label: "Cancel turn" },
};
const fileDecisions: FileChangeApprovalDecision[] = ["accept", "acceptForSession", "decline", "cancel"];
function tokens(args: string[]) {
  return args.map(arg => /^[\w./:-]+$/.test(arg) ? arg : JSON.stringify(arg)).join(" ");
}

function option(native: CommandExecutionApprovalDecision, index: number): Option[] {
  if (typeof native === "string") return Object.hasOwn(basic, native) ? [{ ...basic[native], native }] : [];
  if (!native || typeof native !== "object" || Object.keys(native).length !== 1) return [];
  if ("acceptWithExecpolicyAmendment" in native) {
    const prefix = native.acceptWithExecpolicyAmendment?.execpolicy_amendment;
    if (Array.isArray(prefix) && Object.keys(native.acceptWithExecpolicyAmendment).length === 1 && prefix.length && prefix.every(t => typeof t === "string")) {
      return [{ id: `amendment-${index}`, label: `Accept and allow commands starting with ${tokens(prefix)}`, native }];
    }
  } else if ("applyNetworkPolicyAmendment" in native) {
    const rule = native.applyNetworkPolicyAmendment?.network_policy_amendment;
    if (rule && Object.keys(native.applyNetworkPolicyAmendment).length === 1 && Object.keys(rule).length === 2 &&
        typeof rule.host === "string" && rule.host && (rule.action === "allow" || rule.action === "deny")) {
      return [{ id: `amendment-${index}`, label: `${rule.action === "allow" ? "Allow" : "Deny"} network access to ${rule.host} in future requests`, native }];
    }
  }
  return [];
}

function commandOptions(p: RequestParams<"item/commandExecution/requestApproval">): Option[] {
  if (p.availableDecisions != null) return Array.isArray(p.availableDecisions) ? p.availableDecisions.flatMap(option) : [];
  if (p.kind === "humanCommand") return (["accept", "decline", "cancel"] as const).flatMap(option);
  const decisions: CommandExecutionApprovalDecision[] = ["accept", "acceptForSession"];
  if (p.proposedExecpolicyAmendment) decisions.push({ acceptWithExecpolicyAmendment: { execpolicy_amendment: p.proposedExecpolicyAmendment } });
  for (const rule of p.proposedNetworkPolicyAmendments ?? []) decisions.push({ applyNetworkPolicyAmendment: { network_policy_amendment: rule } });
  decisions.push("decline", "cancel");
  return decisions.flatMap(option);
}

/** Keep amendment payloads on the adapter. The client can only select an offered id. */
function approval<D extends CommandExecutionApprovalDecision>(request: Extract<PendingRequest, { kind: "command" | "file_change" }>, options: Option<D>[]) {
  return {
    request: { ...request, choices: options.map(({ id, label }) => ({ id, label })) },
    answer(response: RequestResponse) {
      const id = response.kind === "approval_choice" ? response.id : response.kind === "decision" ? response.decision : undefined;
      const choice = options.find(o => o.id === id);
      if (!choice) throw new Error("That decision was not offered for this request");
      return { decision: choice.native };
    },
  };
}

function codexApproval(method: string, raw: unknown, id: string) {
  const base = { id, defaultToNo: false, choices: [] };
  switch (method) {
    case "item/commandExecution/requestApproval": {
      const p = raw as RequestParams<"item/commandExecution/requestApproval">;
      return approval({ ...base, kind: "command", itemId: p.itemId, turnId: p.turnId, reason: p.reason ?? null,
        defaultToNo: p.kind === "humanCommand", commandKnown: !!p.command, cwd: p.cwd ?? null,
        command: p.command ? commandDisplay(p.command).text : p.kind === "writeStdin" ? "Send input to a running command" : "Run a command",
        grantsAccess: !!(p.additionalPermissions || p.networkApprovalContext) }, commandOptions(p));
    }
    case "item/fileChange/requestApproval": {
      const p = raw as RequestParams<"item/fileChange/requestApproval">;
      // This version declares a fixed file decision enum. Respect a narrower runtime menu if sent.
      const offered = "availableDecisions" in p ? p.availableDecisions : null;
      const decisions = offered == null ? fileDecisions : Array.isArray(offered)
        ? offered.filter((value): value is FileChangeApprovalDecision => fileDecisions.includes(value)) : [];
      return approval({ ...base, kind: "file_change", itemId: p.itemId, turnId: p.turnId, reason: p.reason ?? null,
        changes: [], grantRoot: p.grantRoot ?? null }, decisions.map(native => ({ ...basic[native], native })));
    }
  }
}

type PendingServerRequest = { threadId: string; question?: QuestionItem; answer: (response: RequestResponse) => void; cancel: () => void };

type RequestRoute = {
  root: boolean;
  teamMember: boolean;
  asyncQuestions: boolean;
  started: () => void;
  changes: (itemId: string) => Extract<Item, { kind: "tool" }>["changes"] | undefined;
  notice: (item: Item) => void;
};

export class ServerRequests {
  private readonly requests = new Map<string, PendingServerRequest>();

  private readonly items: LiveItems;
  private readonly emit: (event: HarnessEvent) => void;
  private readonly changed: () => void;

  constructor(items: LiveItems, emit: (event: HarnessEvent) => void, changed: () => void) {
    this.items = items;
    this.emit = emit;
    this.changed = changed;
  }

  get blocking() { return [...this.requests.values()].some(request => !request.question); }
  get(id: string) { return this.requests.get(id); }
  delete(id: string) { this.requests.delete(id); }

  resolved(id: string, threadId?: string) {
    const request = this.requests.get(id);
    if (!request || threadId !== undefined && request.threadId !== threadId) return;
    this.requests.delete(id);
    if (!request.question) this.emit({ type: "request.resolved", requestId: id });
    this.changed();
  }

  clear(disconnected = false) {
    for (const [id, request] of this.requests) {
      if (!disconnected) request.cancel();
      else if (!request.question) this.emit({ type: "request.resolved", requestId: id });
    }
    this.requests.clear();
  }

  open(method: string, params: unknown, id: string, threadId: string, route: RequestRoute): Promise<NativeResponse> {
    if (method === "mcpServer/elicitation/request") {
      const p = params as McpServerElicitationRequestParams;
      if (p.mode === "openai/userVerification") {
        const text = "Codex requires user verification. Open this conversation in the Codex CLI to continue.";
        const now = Date.now();
        route.notice({ kind: "notice", id: randomUUID(), turnId: p.turnId,
          text, level: "warning", status: "completed", startedAt: now, completedAt: now });
        return Promise.reject(new Error(text));
      }
    }
    const approval = codexApproval(method, params, id);
    let request = approval?.request ?? toPendingRequest(method, params, id);
    if (method === planRequest && request?.kind === "plan_approval") {
      if (route.teamMember || !route.root) {
        return Promise.reject(new Error("Plan implementation is unavailable for this thread"));
      }
      route.started();
      // Some runtimes send only the request. Keep its plan available after the decision.
      request = { ...request, itemId: this.items.rememberPlan(request.turnId, request.plan, request.itemId) };
    }
    // The approval itself carries no paths; the file change item it's about does.
    if (method === "item/fileChange/requestApproval" && request?.kind === "file_change" && request.itemId) {
      const changes = route.changes(request.itemId);
      if (changes) request = { ...request, changes };
    }
    if (!request) {
      // Requests we don't opt into (client tools, attestation, external auth).
      return Promise.reject(new Error(`Terret does not handle ${method}`));
    }
    return new Promise((resolve, reject) => {
      const answer = (r: RequestResponse) => {
        validateMcpResponse(request, r);
        if (request.kind === "plan_approval" && request.itemId && r.kind === "decision" && r.decision !== "allow")
          this.items.declinePlan(request.itemId);
        resolve(approval ? approval.answer(r) : toCodexResponse(method, params, r));
      };
      const cancel = () => approval && !approval.request.choices.some(choice => choice.id === "cancel")
        ? reject(new Error("Session closed before approval")) : answer({ kind: "decision", decision: "cancel" });
      if (route.root && route.asyncQuestions && request.kind === "question" && request.turnId && request.itemId && (params as RequestParams<"item/tool/requestUserInput">).isBlocking === false) {
        const question = { ...questionItem(request.turnId, request.itemId, request.questions), requestId: id };
        this.requests.set(id, { threadId, answer, cancel, question });
        this.emit({ type: "item.completed", item: question });
      } else {
        this.requests.set(id, { threadId, answer, cancel });
        this.emit({ type: "request.opened", request });
      }
      this.changed();
    });
  }
}

function fieldless(p: McpServerElicitationRequestParams) {
  if (p.mode !== "form") return false;
  const properties = (p.requestedSchema as { properties?: unknown } | null)?.properties;
  return !properties || typeof properties === "object" && Object.keys(properties).length === 0;
}

function toPendingRequest(method: string, raw: unknown, id: string): PendingRequest | null {
  switch (method) {
    case planRequest:
      return implementationRequest(raw, id);
    case "item/permissions/requestApproval": {
      const p = raw as RequestParams<"item/permissions/requestApproval">;
      return { id, defaultToNo: false, kind: "permissions", turnId: p.turnId, itemId: p.itemId, reason: p.reason, permissions: p.permissions,
        choices: [{ id: "allow", label: "Allow once" }, { id: "allow_session", label: "Allow for this session" }, { id: "deny", label: "Deny" }] };
    }
    case "item/tool/requestUserInput": {
      const p = raw as RequestParams<"item/tool/requestUserInput">;
      return {
        id,
        kind: "question",
        defaultToNo: false,
        turnId: p.turnId,
        itemId: p.itemId,
        reason: null,
        questions: p.questions.map((q) => ({
          id: q.id,
          header: q.header,
          question: q.question,
          options: (q.options ?? []).map((o) => ({ label: o.label, description: o.description })),
          allowOther: q.isOther,
          multiSelect: false,
          secret: q.isSecret,
        })),
      };
    }
    case "mcpServer/elicitation/request": {
      const p = raw as McpServerElicitationRequestParams;
      const base = { id, defaultToNo: false, kind: "mcp_elicitation" as const, turnId: p.turnId, itemId: null, reason: null, server: p.serverName };
      if (p.mode === "url") return { ...base, mode: "url", message: p.message, url: p.url };
      if (p.mode === "openai/userVerification") return null;
      // A fieldless form asks for approval to run an MCP tool.
      if (fieldless(p)) {
        const tool = /\brun tool "([^"]+)"/.exec(p.message)?.[1];
        return { id, defaultToNo: false, kind: "tool", turnId: p.turnId, itemId: null, reason: tool ? null : p.message,
          name: tool ? `mcp__${p.serverName}__${tool}` : p.serverName, title: tool ? `${p.serverName} ${tool}` : `${p.serverName} tool`, input: null,
          choices: [{ id: "allow", label: "Allow once" }, { id: "deny", label: "Deny" }] };
      }
      return { ...base, mode: "form", message: p.message, schema: p.requestedSchema };
    }
    default:
      return null;
  }
}

function toCodexResponse(method: string, params: unknown, response: RequestResponse): NativeResponse {
  switch (method) {
    case planRequest:
      return { decision: response.kind === "decision" && response.decision === "allow" ? "accept" : "decline" } satisfies PlanResponse;
    case "item/permissions/requestApproval": {
      const requested = (params as RequestParams<"item/permissions/requestApproval">).permissions;
      const id = response.kind === "approval_choice" ? response.id : response.kind === "decision" ? response.decision : undefined;
      const allow = id === "allow" || id === "allow_session";
      const permissions = allow ? requested : {};
      return {
        permissions, scope: id === "allow_session" ? "session" : "turn",
      } satisfies PermissionsRequestApprovalResponse;
    }
    case "item/tool/requestUserInput": {
      const answers = response.kind === "answers" ? Object.fromEntries(Object.entries(response.answers).map(([id, answers]) => [id, { answers }])) : {};
      return { answers } satisfies ToolRequestUserInputResponse;
    }
    case "mcpServer/elicitation/request": {
      const result: McpServerElicitationRequestResponse = { action: "decline", content: null, _meta: null };
      if (response.kind === "elicitation") {
        result.action = response.action;
        if (response.action === "accept") result.content = response.content ?? null;
      } else if (response.kind === "decision" && response.decision === "allow" ||
          response.kind === "approval_choice" && response.id === "allow" && fieldless(params as McpServerElicitationRequestParams)) {
        result.action = "accept";
        if (fieldless(params as McpServerElicitationRequestParams)) result.content = {};
      } else if (response.kind === "decision" && response.decision === "cancel") result.action = "cancel";
      return result;
    }
    default:
      throw new Error(`Terret does not handle ${method}`);
  }
}
