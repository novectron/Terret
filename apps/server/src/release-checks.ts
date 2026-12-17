import type { Harness } from "@terret/harness-api";
import { ReleaseCheck, type HarnessProbe } from "@terret/protocol";

type Check = { key: string; until: number; result: Promise<ReleaseCheck> };

/** A release lookup is independent of sign-in and cannot make a working CLI unavailable. */
export class ReleaseChecks {
  private checks = new Map<string, Check>();

  invalidate(id: string) { this.checks.delete(id); }

  async check(adapter: Pick<Harness, "id" | "checkForUpdates">, probe: HarnessProbe, refresh = false): Promise<ReleaseCheck> {
    const channel = probe.setup?.updateChannel;
    if (!probe.installed || !channel || !adapter.checkForUpdates) return { status: "unknown" };
    const key = JSON.stringify([probe.path, probe.version, channel]);
    const cached = this.checks.get(adapter.id);
    if (cached?.key === key && (!cached.until || !refresh && cached.until > Date.now())) return cached.result;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<ReleaseCheck>(resolve => {
      timer = setTimeout(() => { resolve({ status: "unknown" }); controller.abort(); }, 20_000);
    });
    const request = Promise.resolve().then(() => adapter.checkForUpdates!(probe, controller.signal));
    const result = Promise.race([request, timeout]).then(value => ReleaseCheck.parse(value))
      .catch((): ReleaseCheck => ({ status: "unknown" })).finally(() => clearTimeout(timer));
    const entry = { key, until: 0, result };
    this.checks.set(adapter.id, entry);
    const answer = await result;
    if (this.checks.get(adapter.id) !== entry) return { status: "unknown" };
    if (answer.status === "unknown") this.invalidate(adapter.id);
    else entry.until = Date.now() + 3600_000;
    return answer;
  }
}
