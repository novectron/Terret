import { sandboxNotice } from "./sandbox-notice.ts";
import { BusyError } from "@terret/harness-api";
import { type SessionSettings } from "@terret/protocol";
import type { CodexConnection } from "./connection.ts";
import type { ThreadSettings } from "./generated/protocol.ts";
import { windowsSandbox, codexPolicyFor } from "./modes.ts";
import { effectivePermission, fromThreadSettings, launchPermission, matchesPermission, permissionReported, samePermission, turnPermission, verifyPermissionChoice, withoutGrantedRoots } from "./permissions.ts";
import { CodexRpcError } from "./rpc.ts";

type Readback = ReturnType<typeof fromThreadSettings>;
const unconfirmed = "Codex did not confirm the requested permission mode.";
const chooseMode = "Choose a mode it can apply before sending.";

export class SessionPermissions {
  private native?: Readback;
  private confirmed?: Readback;
  private pending?: { acknowledge?: (actual: Readback) => void };
  private failure?: string;
  private changed = false;
  private granted: string[] = [];
  sandbox: Awaited<ReturnType<typeof windowsSandbox>>;

  adopt(actual: Readback & { runtimeWorkspaceRoots?: string[] }, current: SessionSettings) {
    this.granted = actual.runtimeWorkspaceRoots ?? [];
    this.native = actual;
    const visible = withoutGrantedRoots(actual, this.granted);
    this.confirmed = (current.inheritPermissionMode && permissionReported(visible) ||
      current.mode === "custom" && !current.inheritPermissionMode && matchesPermission(visible, launchPermission(current))) ? visible : undefined;
    this.failure = undefined;
    this.changed = false;
  }

  readback(actual: Readback) {
    this.native = actual;
  }

  /** Roots sent with a turn. Until Codex accepts the turn, both the previous and the new roots may be reported. */
  grant(roots: string[], accepted: boolean) {
    this.granted = accepted ? roots : [...new Set([...this.granted, ...roots])];
  }

  private get actual() { return this.native && withoutGrantedRoots(this.native, this.granted); }

  updated(settings: ThreadSettings) {
    const actual = fromThreadSettings(settings);
    this.readback(actual);
    this.pending?.acknowledge?.(actual);
    this.changed = !this.pending;
    return effectivePermission(withoutGrantedRoots(actual, this.granted)).mode;
  }

  get updating() { return !!this.pending; }
  get failed() { return !!this.failure; }

  matches(current: SessionSettings) {
    const actual = this.actual;
    if (!permissionReported(actual)) return false;
    if (current.inheritPermissionMode || current.mode === "custom")
      return !!this.confirmed && samePermission(actual, this.confirmed);
    return matchesPermission(actual, launchPermission(current), true);
  }

  report(current: SessionSettings) {
    const report = this.actual && effectivePermission(this.actual).report;
    if (this.failure) return { ...(report ?? { label: "Unconfirmed permissions" }), note: this.failure };
    if (!report || report.note || this.matches(current) && !this.pending) return report;
    return { ...report, note: this.changed ? "Codex changed its active permissions. " + chooseMode : unconfirmed };
  }

  assert(current: SessionSettings) {
    if (this.pending) throw new BusyError();
    if (this.failure) throw new Error(this.failure);
    if (!this.matches(current)) throw new Error(unconfirmed + " " + chooseMode);
  }

  async checkSandbox(conn: CodexConnection, current: SessionSettings, mode = current.mode, recheck = false) {
    const choice = current.nativePermission;
    const sandbox = mode === "custom" ? (choice?.kind === "custom" ? choice.sandbox : this.report(current)?.policy?.sandbox)
      : codexPolicyFor(mode).sandbox;
    await this.checkSandboxPolicy(conn, sandbox === "danger-full-access" ||
      mode === "custom" && choice?.kind === "profile" && choice.id === ":danger-full-access", recheck);
  }

  private async checkSandboxPolicy(conn: CodexConnection, fullAccess: boolean, recheck: boolean) {
    if (this.sandbox && this.sandbox !== "ready" && !fullAccess) {
      if (recheck) this.sandbox = await windowsSandbox(conn) ?? this.sandbox;
      if (this.sandbox !== "ready") throw new Error(sandboxNotice[this.sandbox] + ' Choose "Set up in Codex".');
    }
  }

  async change(conn: CodexConnection, threadId: string, cwd: string, next: SessionSettings, busy: boolean, commit: () => void) {
    if (this.pending || busy) throw new BusyError();
    const pending: NonNullable<SessionPermissions["pending"]> = {};
    this.pending = pending;
    const { rpc } = conn;
    try {
      const choice = await verifyPermissionChoice(rpc, cwd, next);
      await this.checkSandboxPolicy(conn, choice.sandbox === "danger-full-access" || choice.permissions === ":danger-full-access", true);
      const preset = next.mode !== "custom";
      if (!this.actual || !matchesPermission(this.actual, choice, preset) ||
          this.actual.activePermissionProfile && !choice.permissions && !preset) {
        const signal = AbortSignal.timeout(5000);
        const reported = new Promise<boolean>(resolve => {
          pending.acknowledge = actual => {
            if (matchesPermission(withoutGrantedRoots(actual, this.granted), choice, preset)) resolve(true);
          };
          signal.addEventListener("abort", () => resolve(false), { once: true });
        });
        try {
          await rpc.call("thread/settings/update", { threadId, ...turnPermission(next) }, signal);
          if (!await reported || !this.actual || !matchesPermission(this.actual, choice, preset)) {
            this.failure = "Codex did not confirm the requested permissions. " + chooseMode;
            throw new Error(this.failure);
          }
        } catch (error) {
          if (!(error instanceof CodexRpcError)) this.failure ??= "Codex did not confirm its current permissions.";
          throw error;
        }
      }
      this.failure = undefined;
      this.changed = false;
      this.confirmed = this.actual;
      commit();
    } finally {
      if (this.pending === pending) this.pending = undefined;
    }
  }
}
