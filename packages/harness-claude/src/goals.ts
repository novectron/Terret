import { validateClaudeGoal } from "./goal-validation.ts";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { BusyError, type DispatchOptions } from "@terret/harness-api";
import { type ConditionGoal, type GoalPatch } from "@terret/protocol";

type Commands = { name: string; builtin?: boolean }[];
export const supportsGoal = (commands?: Commands) => !!commands?.some(c => c.name === "goal" && c.builtin === true);

function text(content: string | readonly { type: string }[]) {
  return typeof content === "string" ? content : content.flatMap(block =>
    block.type === "text" && "text" in block ? [block.text] : []).join("");
}

export function goalStatus(output: string): ConditionGoal | null | undefined {
  output = output.replaceAll("\r\n", "\n").trim();
  if (output === "No goal set" || output.startsWith("No goal set. Usage:") || output.startsWith("Goal cleared: ")) return null;
  const reason = /\nLast (?:check|evaluation):\s*([^]*\S)$/.exec(output);
  const summary = reason ? output.slice(0, reason.index) : output;
  const status = /^Goal (active|achieved): ([\s\S]+) \((not yet evaluated|\d+ turns?)([^)\n]*)\)(?:\n([\s\S]+))?$/.exec(summary);
  if (!status) return undefined;
  const [, verdict, objective, turns, counters, notes] = status;
  const detail = [counters?.replace(/^,\s*/, ""), notes].filter(Boolean).join("\n");
  return { source: "condition", objective: objective!, status: verdict === "active" ? "active" : "complete",
    checks: Number.parseInt(turns!, 10) || 0, lastReason: reason?.[1], detail: detail || undefined };
}

/** The SDK sends goal acknowledgments as synthetic replies and unmet checks as Stop feedback. */
export class ClaudeGoals {
  goal: ConditionGoal | null = null;
  expired = false;
  private local?: { promise: Promise<void>; finish(error?: Error): void };
  private readonly send: (command: string) => void;
  private readonly publish: (goal?: ConditionGoal | null) => void;

  constructor(send: (command: string) => void, publish: (goal?: ConditionGoal | null) => void) {
    this.send = send;
    this.publish = publish;
  }

  async update(patch: GoalPatch | null, checkIdle: () => void, set: (command: string) => Promise<unknown>,
    beforeDispatch?: DispatchOptions["beforeDispatch"]) {
    await this.local?.promise;
    if (!patch) {
      const check = beforeDispatch && await beforeDispatch();
      checkIdle();
      check?.();
      return this.request("/goal clear");
    }
    checkIdle();
    if (!patch.objective || patch.status === "paused" || patch.tokenBudget !== undefined) throw new Error("Claude Code goals can only be set or cleared.");
    validateClaudeGoal(patch.objective);
    await set(`/goal ${patch.objective}`);
  }

  refresh() { return this.local?.promise ?? this.request("/goal"); }

  close() { this.local?.finish(new Error("Claude Code closed before confirming the goal.")); }

  frame(msg: SDKMessage): boolean {
    if (msg.type === "result" && msg.subtype === "success" && msg.local_command === "goal") {
      if (this.expired) return true;
      const goal = goalStatus(msg.result);
      if (goal !== undefined) this.apply(goal);
      if (this.local) {
        this.local.finish(goal === undefined || msg.is_error ? new Error(msg.result || "Claude Code did not report a goal status.") : undefined);
        return true;
      }
    }
    if (msg.type === "assistant" && msg.parent_tool_use_id === null && msg.message.model === "<synthetic>" && !msg.error) {
      const output = text(msg.message.content).trim();
      if (output.startsWith("Goal set: ")) {
        this.apply({ source: "condition", objective: output.slice(10), status: "active", checks: 0 });
        return true;
      }
      const status = goalStatus(output);
      if (status !== undefined) {
        this.apply(status);
        return true;
      }
      if (this.local) return true;
    }
    if (msg.type === "user" && msg.parent_tool_use_id === null && msg.isSynthetic && this.goal?.status === "active") {
      const output = text(msg.message.content);
      const prefix = `Stop hook feedback:\n[${this.goal.objective}]: `;
      if (output.startsWith(prefix)) {
        this.apply({ ...this.goal, checks: this.goal.checks + 1, lastReason: output.slice(prefix.length).trim() });
      }
    }
    if (msg.type === "system" && msg.subtype === "informational" && msg.content.startsWith("Goal cleared after an unrecoverable error (")) {
      this.apply(null);
    }
    return false;
  }

  reset() { this.apply(null); }

  private request(command: string) {
    if (this.local) throw new BusyError();
    let finish!: (error?: Error) => void;
    const promise = new Promise<void>((resolve, reject) => {
      // Local results have no request ID. Retry on a fresh query for the same session.
      const timer = setTimeout(() => {
        this.expired = true;
        finish(new Error("Claude Code did not confirm the goal in time."));
      }, 10_000);
      finish = error => {
        clearTimeout(timer);
        this.local = undefined;
        if (error) reject(error);
        else resolve();
      };
    });
    this.local = { promise, finish };
    try { this.send(command); }
    catch (err) { finish(err instanceof Error ? err : new Error(String(err))); }
    return promise;
  }

  private apply(goal: ConditionGoal | null) {
    this.goal = goal;
    this.publish(goal);
  }
}
