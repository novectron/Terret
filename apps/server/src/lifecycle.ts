import type { LastClientPolicy } from "@terret/protocol";

export type LifecycleOptions = {
  policy: () => LastClientPolicy;
  /** True when no agent turn is running. Sessions plug in here later. */
  isIdle: () => boolean;
  /** An external editor may still return a draft after its renderer disconnects. */
  isSavingDraft?: () => boolean;
  shutdown: (reason: string) => void;
  /** Delay before acting on "no clients", so a window reload doesn't kill the server. */
  graceMs: number;
};

/**
 * Applies `server.onLastClientDisconnect`:
 *   keep-running   never stops on its own
 *   stop           stops once no client has been connected for `graceMs`
 *   stop-when-idle as `stop`, but also waits until no agent is working
 */
export class Lifecycle {
  private clients = 0;
  private disposed = false;
  private timer: NodeJS.Timeout | undefined;

  private readonly opts: LifecycleOptions;

  constructor(opts: LifecycleOptions) {
    this.opts = opts;
  }

  get clientCount() {
    return this.clients;
  }

  clientConnected(): void {
    this.clients++;
    this.cancel();
  }

  clientDisconnected(): void {
    this.clients = Math.max(0, this.clients - 1);
    this.evaluate();
  }

  /** Call when the policy setting or agent activity changes. */
  evaluate(): void {
    this.cancel();
    if (this.disposed || this.clients > 0 || this.opts.isSavingDraft?.()) return;
    const policy = this.opts.policy();
    if (policy === "keep-running") return;
    if (policy === "stop-when-idle" && !this.opts.isIdle()) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      // Re-check: a client may have connected or work may have started meanwhile.
      if (this.clients > 0 || this.opts.isSavingDraft?.()) return;
      const now = this.opts.policy();
      if (now === "keep-running" || (now === "stop-when-idle" && !this.opts.isIdle())) return;
      this.opts.shutdown(`no clients connected (policy: ${now})`);
    }, this.opts.graceMs);
    this.timer.unref?.();
  }

  dispose(): void {
    this.disposed = true;
    this.cancel();
  }

  private cancel(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }
}
