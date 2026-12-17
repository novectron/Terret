import type { ServerNotification } from "./generated/protocol.ts";
import { ThreadGoal, type GoalPatch } from "@terret/protocol";
import { CodexRpcError, type CodexRpc } from "./rpc.ts";

const goalsDisabled = (err: unknown) => err instanceof CodexRpcError && /goals? (?:is |are )?disabled/i.test(err.message);

class InvalidGoal extends Error {}

function parseGoal(value: unknown, threadId: string): ThreadGoal {
  const parsed = ThreadGoal.safeParse(value);
  if (!parsed.success) throw new InvalidGoal(parsed.error.message);
  if (parsed.data.threadId !== threadId) throw new InvalidGoal("Goal belongs to a different thread");
  return parsed.data;
}

export async function readGoal(rpc: CodexRpc, threadId: string) {
  const result = await rpc.call("thread/goal/get", { threadId }, AbortSignal.timeout(5000));
  return result.goal === null ? null : parseGoal(result.goal, threadId);
}

/** Per connection, so a late reply from a dead writer cannot update its replacement. */
export class ThreadGoals {
  private revision = 0;
  private disabled = false;
  goal: ThreadGoal | null | undefined;
  private readonly rpc: CodexRpc;
  private readonly threadId: string;
  private readonly publish: (goal?: ThreadGoal | null) => void;
  private readonly warn: (err: unknown) => void;

  constructor(
    rpc: CodexRpc, threadId: string, publish: (goal?: ThreadGoal | null) => void, warn: (err: unknown) => void,
  ) {
    this.rpc = rpc;
    this.threadId = threadId;
    this.publish = publish;
    this.warn = warn;
  }

  async refresh() {
    if (this.disabled) return false;
    const revision = ++this.revision;
    try {
      const goal = await readGoal(this.rpc, this.threadId);
      if (this.disabled || this.rpc.closed) return false;
      if (revision === this.revision) this.apply(goal);
      return true;
    } catch (err) {
      if (revision === this.revision && !this.rpc.closed) {
        if (err instanceof InvalidGoal || goalsDisabled(err)) this.disable(err);
        else this.warn(err);
      }
      return false;
    }
  }

  async update(patch: GoalPatch | null) {
    if (patch?.status === undefined && patch?.tokenBudget !== undefined && this.goal?.status === "budgetLimited" &&
      (patch.tokenBudget === null || patch.tokenBudget > this.goal.tokensUsed)) patch = { ...patch, status: "active" };
    return this.write(patch);
  }

  private async write(patch: GoalPatch | null) {
    const revision = ++this.revision;
    const threadId = this.threadId;
    const signal = AbortSignal.timeout(5000);
    try {
      let goal = null;
      if (patch) {
        const result = await this.rpc.call("thread/goal/set",
          { threadId, origin: "user", ...patch }, signal);
        goal = parseGoal(result.goal, threadId);
      } else {
        await this.rpc.call("thread/goal/clear",
          { threadId, origin: "user" }, signal);
      }
      if (revision === this.revision) {
        this.disabled = false;
        this.apply(goal);
      } else {
        // A refresh or notification during the write may describe either side of it.
        void this.refresh();
      }
      return goal;
    } catch (err) {
      if (goalsDisabled(err) || err instanceof InvalidGoal) this.disable(err);
      if (err instanceof InvalidGoal) throw new Error("Codex returned an unsupported goal. Check it in the Codex CLI.", { cause: err });
      if (goalsDisabled(err)) throw new Error("Thread goals are disabled. Enable them in the Codex CLI before trying again.", { cause: err });
      throw err;
    }
  }

  notify(n: Extract<ServerNotification, { method: "thread/goal/updated" | "thread/goal/cleared" }>) {
    if (this.disabled || n.params.threadId !== this.threadId) return;
    try { this.apply(n.method === "thread/goal/cleared" ? null : parseGoal(n.params.goal, this.threadId)); }
    catch (error) { this.disable(error); }
  }

  private apply(goal: ThreadGoal | null | undefined) {
    this.revision++;
    this.goal = goal;
    this.publish(goal);
  }

  private disable(err: unknown) {
    if (this.disabled || this.rpc.closed) return;
    this.disabled = true;
    this.warn(err);
    this.apply(undefined);
  }
}
