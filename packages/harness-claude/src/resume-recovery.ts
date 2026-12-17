import type { SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { DispatchOptions } from "@terret/harness-api";
import { CLAUDE_ERROR_RESULT, CLAUDE_RESUME_ERROR_SUBTYPE, CLAUDE_RESUME_NOT_FOUND, hasMissingResumeDiagnostic, missingClaudeResume } from "./native-info.ts";

type ReplayInput = { message: SDKUserMessage; beforeDispatch?: DispatchOptions["beforeDispatch"] };

export class ResumeRecovery {
  readonly inputs: ReplayInput[] = [];
  private diagnostic = "";
  private deferred: SDKMessage[] = [];
  ending = false;

  readonly id: string;

  constructor(id: string) { this.id = id; }

  stderr(chunk: string) {
    this.diagnostic = (this.diagnostic + chunk).slice(-4096);
    if (this.deferred.length && hasMissingResumeDiagnostic(this.id, this.diagnostic)) this.ending = true;
  }

  frames(msg: SDKMessage, activity: boolean): SDKMessage[] {
    if (this.ending) return [];
    if (msg.type === "result" && msg.subtype === CLAUDE_RESUME_ERROR_SUBTYPE) {
      const detail = msg.errors.join("\n").trim();
      const missing = CLAUDE_RESUME_NOT_FOUND + this.id;
      this.ending = detail === missing || detail === CLAUDE_ERROR_RESULT + missing;
      const startupError = !detail && !msg.num_turns && (!msg.terminal_reason || msg.terminal_reason === "turn_setup_failed");
      if (this.ending || startupError) {
        this.deferred = [msg];
        this.ending ||= hasMissingResumeDiagnostic(this.id, this.diagnostic);
        return [];
      }
    }
    if (!this.deferred.length) return [msg];
    // An empty startup error needs the exit diagnostic. Bookkeeping isn't evidence of a new turn.
    const emptyAck = msg.type === "result" && msg.subtype === "success" && !msg.is_error && msg.num_turns === 0 && !msg.result;
    if (!activity || emptyAck) {
      this.deferred.push(msg);
      return [];
    }
    return [...this.drain(), msg];
  }

  drain() {
    return this.deferred.splice(0);
  }

  isMissing(failure: unknown) {
    return missingClaudeResume(this.id, failure, this.diagnostic);
  }
}
