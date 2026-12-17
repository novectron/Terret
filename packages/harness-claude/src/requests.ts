import { randomUUID } from "node:crypto";
import type { CanUseTool, OnElicitation, PermissionResult } from "@anthropic-ai/claude-agent-sdk";
import { RequestNotPendingError, type HarnessEvent, type SessionConfig } from "@terret/harness-api";
import { validateMcpResponse, type PendingRequest, type RequestResponse } from "@terret/protocol";
import { toolApproval } from "./approvals.ts";
import type { ClaudeSettings } from "./live-settings.ts";
import { changesFromInput, classifyTool, isFileChangeTool } from "./mapping.ts";
import type { ClaudeRun } from "./run.ts";
import type { ClaudeMessages } from "./translate.ts";

type Pending = {
  request: PendingRequest;
  answer: (response: RequestResponse) => boolean;
};

type RequestHost = {
  config(): SessionConfig;
  turnId(): string | null;
  emit(event: HarnessEvent): void;
  refreshStatus(): void;
  log: (level: "warn", message: string, detail: Record<string, unknown>) => void;
  messages: ClaudeMessages;
  live: ClaudeSettings;
};

const canceled: RequestResponse = { kind: "decision", decision: "cancel" };

export class ClaudeRequests {
  private readonly pending = new Map<string, Pending>();
  private readonly host: RequestHost;
  private readonly run: ClaudeRun;

  constructor(run: ClaudeRun, host: RequestHost) {
    this.run = run;
    this.host = host;
  }

  get waiting() { return this.pending.size > 0; }

  async respond(requestId: string, response: RequestResponse): Promise<void> {
    const p = this.pending.get(requestId);
    if (!p) throw new RequestNotPendingError(requestId);
    validateMcpResponse(p.request, response);
    if ("choices" in p.request && p.request.choices) {
      const id = response.kind === "approval_choice" ? response.id : response.kind === "decision" ? response.decision : undefined;
      if (!p.request.choices.some(choice => choice.id === id)) throw new Error("That decision was not offered for this request");
    }
    if (!p.answer(response)) throw new RequestNotPendingError(requestId);
  }

  readonly canUseTool: CanUseTool = (toolName, input, opts) => {
    if (this.host.config().toolServers?.some(server => server.kind === "sdk" &&
      server.preapprovedTools?.some(name => toolName === `mcp__${server.name}__${name}`))) {
      return Promise.resolve({ behavior: "allow", updatedInput: input, toolUseID: opts.toolUseID });
    }
    const turnId = this.host.turnId();
    const id = opts.toolUseID || randomUUID();
    const base = { id, turnId, itemId: opts.toolUseID ?? null, reason: opts.decisionReason ?? opts.description ?? null, defaultToNo: opts.defaultToNo === true };

    if (toolName === "AskUserQuestion") {
      const questions = (Array.isArray(input.questions) ? input.questions : []) as {
        question: string;
        header: string;
        multiSelect?: boolean;
        options?: { label: string; description?: string }[];
      }[];
      const request: PendingRequest = {
        ...base,
        kind: "question",
        questions: questions.map((q, i) => ({
          id: String(i),
          header: q.header,
          question: q.question,
          options: (q.options ?? []).map((o) => ({ label: o.label, description: o.description ?? "" })),
          allowOther: true,
          multiSelect: q.multiSelect === true,
          secret: false,
        })),
      };
      return this.ask(request, AbortSignal.any([opts.signal, this.run.signal]), (response): PermissionResult => {
        if (response.kind !== "answers") return { behavior: "deny", message: "The user dismissed the question.", toolUseID: opts.toolUseID };
        const answers: Record<string, string> = {};
        questions.forEach((q, i) => {
          const a = response.answers[String(i)];
          if (a?.length) answers[q.question] = a.join(", ");
        });
        return { behavior: "allow", updatedInput: { ...input, answers }, toolUseID: opts.toolUseID };
      });
    }

    if (toolName === "ExitPlanMode") {
      const plan = typeof input.plan === "string" ? input.plan : "";
      const request: PendingRequest = { ...base, kind: "plan_approval", plan };
      this.host.messages.onToolUse(this.run, id, toolName, input, turnId);
      const signal = AbortSignal.any([opts.signal, this.run.signal]);
      return this.ask(request, signal, async (response): Promise<PermissionResult> => {
        if (response.kind === "decision" && (response.decision === "allow" || response.decision === "allow_session")) {
          // Confirm settings before Claude can take its first step outside Plan.
          try {
            await this.host.live.update({ planMode: false }, this.run, signal);
            signal.throwIfAborted();
          } catch (err) {
            if (signal.aborted) return { behavior: "deny", message: "Could not leave plan mode.", toolUseID: opts.toolUseID };
            this.host.log("warn", "claude setPermissionMode failed", { err: String(err) });
            this.host.messages.onToolResult(this.run, id, undefined, "declined", undefined);
            return { behavior: "deny", message: "Could not leave plan mode.", toolUseID: opts.toolUseID };
          }
          return { behavior: "allow", updatedInput: input, toolUseID: opts.toolUseID };
        }
        this.host.messages.onToolResult(this.run, id, undefined, "declined", undefined);
        const message = response.kind === "decision" && response.message ? response.message : "The user wants to keep planning.";
        return { behavior: "deny", message, toolUseID: opts.toolUseID };
      });
    }

    const { menu, permissionsFor } = toolApproval(opts.suppressAlwaysAllowRule ? [] : opts.suggestions);
    let request: PendingRequest;
    if (toolName === "Bash" || toolName === "PowerShell") {
      request = { ...base, ...menu, kind: "command", command: String(input.command ?? ""), cwd: null };
    } else if (isFileChangeTool(toolName)) {
      request = { ...base, ...menu, kind: "file_change", changes: changesFromInput(toolName, input, this.host.config().role === "teamMember") };
    } else {
      const { title } = classifyTool(toolName, input);
      request = { ...base, ...menu, kind: "tool", name: toolName, title: opts.title ?? title, input };
    }
    return this.ask(request, AbortSignal.any([opts.signal, this.run.signal]), (response): PermissionResult => {
      const decision = response.kind === "approval_choice" ? response.id : response.kind === "decision" ? response.decision : "deny";
      const updatedPermissions = permissionsFor(decision);
      if (decision === "allow" || updatedPermissions) {
        return { behavior: "allow", updatedInput: input, toolUseID: opts.toolUseID, ...(updatedPermissions ? { updatedPermissions } : {}) };
      }
      const message = response.kind === "decision" && response.message ? response.message : "The user declined this action.";
      return { behavior: "deny", message, interrupt: decision === "cancel", toolUseID: opts.toolUseID };
    });
  };

  readonly onElicitation: OnElicitation = (req, opts) => {
    const request: PendingRequest = {
      id: opts.requestId || randomUUID(),
      turnId: this.host.turnId(),
      itemId: null,
      reason: req.description ?? null,
      defaultToNo: false,
      kind: "mcp_elicitation",
      server: req.serverName,
      message: req.message,
      mode: req.mode === "url" ? "url" : "form",
      ...(req.requestedSchema !== undefined && { schema: req.requestedSchema }),
      ...(req.url ? { url: req.url } : {}),
    };
    return this.ask(request, AbortSignal.any([opts.signal, this.run.signal]), (response) => {
      if (response.kind === "elicitation") return { action: response.action, ...(response.action === "accept" && { content: response.content }) };
      return { action: response.kind === "decision" && response.decision === "allow" ? "accept"
        : response.kind === "decision" && response.decision === "cancel" ? "cancel" : "decline" };
    });
  };

  private ask<T>(request: PendingRequest, signal: AbortSignal, translate: (r: RequestResponse) => T | Promise<T>): Promise<T> {
    if (signal.aborted) return Promise.resolve(translate(canceled));
    return new Promise<T>((resolve, reject) => {
      let answering = false;
      const finish = async (response: RequestResponse) => {
        try {
          resolve(await translate(response));
        } catch (err) {
          reject(err);
        } finally {
          signal.removeEventListener("abort", cancel);
          this.pending.delete(request.id);
          this.host.emit({ type: "request.resolved", requestId: request.id });
          this.host.refreshStatus();
        }
      };
      const answer = (response: RequestResponse) => {
        if (answering) return false;
        answering = true;
        void finish(response);
        return true;
      };
      const cancel = () => answer(canceled);
      this.pending.set(request.id, { request, answer });
      signal.addEventListener("abort", cancel, { once: true });
      this.host.emit({ type: "request.opened", request });
      this.host.refreshStatus();
    });
  }
}
