import { compareRelease, lookupRelease, type Harness, type UpdateInstallation } from "@terret/harness-api";
import { ReleaseCheck, type HarnessProbe } from "@terret/protocol";

type Release = { status: "unknown" | "error" | "current" | "available"; version?: string; checkedAt?: number };
type Check = { key: string; until: number; controller: AbortController; result: Promise<Release> };

/** A release lookup is independent of sign-in and cannot make a working CLI unavailable. */
export class ReleaseChecks {
  private checks = new Map<string, Check>();

  invalidate(id: string) {
    this.checks.get(id)?.controller.abort();
    this.checks.delete(id);
  }

  clear() {
    for (const id of this.checks.keys()) this.invalidate(id);
  }

  lookup(id: string, installation: UpdateInstallation | undefined, refresh: boolean): Release | Promise<Release> {
    if (!installation?.source) {
      this.invalidate(id);
      return { status: "unknown" };
    }
    const { path, version, route, source } = installation;
    return this.run(id, JSON.stringify([path, version, route, source]), refresh, async signal => {
      const latest = await lookupRelease(source, signal);
      if (!latest) return { status: "error" };
      const order = compareRelease(version, latest);
      return { status: order === undefined ? "unknown" : order < 0 ? "available" : "current", version: latest, checkedAt: Date.now() };
    });
  }

  async check(adapter: Pick<Harness, "id" | "checkForUpdates">, probe: HarnessProbe, refresh = false): Promise<ReleaseCheck> {
    const channel = probe.setup?.updateChannel;
    if (!probe.installed || !channel || !adapter.checkForUpdates) return { status: "unknown" };
    const key = JSON.stringify([probe.path, probe.version, channel]);
    const result = await this.run(adapter.id, key, refresh,
      async signal => ReleaseCheck.parse(await adapter.checkForUpdates!(probe, signal)));
    return result.status === "error" ? { status: "unknown" } : ReleaseCheck.parse(result);
  }

  private run(id: string, key: string, refresh: boolean, lookup: (signal: AbortSignal) => Promise<Release>) {
    const cached = this.checks.get(id);
    if (cached?.key === key && (!cached.until || !refresh && cached.until > Date.now())) return cached.result;
    this.invalidate(id);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20_000);
    const aborted = new Promise<Release>(resolve => {
      controller.signal.addEventListener("abort", () => resolve({ status: "error" }), { once: true });
    });
    const result = Promise.race([lookup(controller.signal), aborted]).catch((): Release => ({ status: "error" }))
      .then((answer): Release => {
        clearTimeout(timer);
        if (this.checks.get(id) !== entry) return { status: "unknown" };
        if (answer.status === "error" || answer.status === "unknown") this.checks.delete(id);
        else entry.until = Date.now() + 3600_000;
        return answer;
      });
    const entry: Check = { key, until: 0, controller, result };
    this.checks.set(id, entry);
    return result;
  }
}
