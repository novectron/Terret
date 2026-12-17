import { compareRelease, type Harness, type UpdateInstallation, type UpdateProvider } from "@terret/harness-api";
import { refreshServerPath, setupTool } from "@terret/platform";
import { ErrorCode, HarnessUpdateTarget, RpcError, type HarnessProbe, type Settings, type UpdatePolicy } from "@terret/protocol";
import type { Router } from "../router.ts";
import type { SessionCore } from "../session-core.ts";
import { ReleaseChecks } from "../release-checks.ts";
import { preflight } from "./preflight.ts";

type Target = {
  provider: UpdateProvider;
  state: HarnessUpdateTarget;
  pending?: Promise<void>;
  path?: string;
  sourceKey?: string;
};

function sourceKey({ path, route, source }: UpdateInstallation) {
  return JSON.stringify([path, route, source]);
}

function initial(adapter: Harness, policy: UpdatePolicy): HarnessUpdateTarget {
  return { id: adapter.id, kind: "harness", policy, testedVersion: adapter.testedVersion,
    installed: null, current: null, status: "unknown" };
}

function inspected(previous: HarnessUpdateTarget, installation?: UpdateInstallation): HarnessUpdateTarget {
  const { id, policy, testedVersion } = previous;
  const current = installation?.version ?? null;
  const order = testedVersion ? compareRelease(current, testedVersion) : undefined;
  const action = installation?.action;
  return {
    id, kind: "harness", policy, testedVersion, installed: !!installation, current, status: "unknown",
    comparison: order === undefined ? undefined : order < 0 ? "older" : order > 0 ? "newer" : "equal",
    route: installation?.route, hint: action?.hint, restartNote: action?.restartNote,
    action: action?.command?.length ? { kind: "open-cli" } : action?.updateUrl ? { kind: "link", url: action.updateUrl } : undefined,
  };
}

/** One snapshot per provider, shared across desktop windows and the tray. */
export class UpdateCenter {
  private readonly core: SessionCore;
  private readonly changed: (snapshot: HarnessUpdateTarget[]) => void;
  private readonly targets = new Map<string, Target>();
  private readonly releases = new ReleaseChecks();
  private timer?: NodeJS.Timeout;

  constructor(core: SessionCore, changed: (snapshot: HarnessUpdateTarget[]) => void) {
    this.core = core;
    this.changed = changed;
  }

  register(router: Router) {
    router.handle("updates.list", async params => {
      if (params?.inspect) await Promise.all([...this.targets.values()].map(target => {
        if (target.state.installed === null && !target.pending) return this.refreshLocal(target.state.id);
      }));
      return this.list();
    })
      .handle("updates.check", async params => {
        const targets = params?.target ? [this.target(params.target)] : [...this.targets.values()];
        await Promise.all(targets.map(target => this.check(target, true)));
        return this.list();
      })
      .handle("updates.preflight", async ({ target }) => (await this.preflight(target)).preview);
  }

  async preflight(id: string) {
    const target = this.target(id);
    const installation = await this.inspect(target).catch(() => {
      throw new RpcError(ErrorCode.Conflict, "Could not inspect this installation. Check the CLI settings.");
    });
    if (this.targets.get(id) !== target) throw new RpcError(ErrorCode.Conflict, "The CLI settings changed. Check again.");
    return preflight(this.core, id, installation);
  }

  private target(id: string) {
    const target = this.targets.get(id);
    if (!target) throw new RpcError(ErrorCode.NotFound, "No update provider for this agent.");
    return target;
  }

  private list() {
    return Array.from(this.targets.values(), target => target.state);
  }

  configure(settings: Settings, previous?: Settings) {
    let changed = false;
    for (const id of this.targets.keys()) {
      if (this.core.harnesses.get(id)?.updates) continue;
      this.targets.delete(id);
      this.releases.invalidate(id);
      changed = true;
    }
    for (const adapter of this.core.harnesses.values()) {
      const { id, updates: provider } = adapter;
      if (!provider) continue;
      const policy = settings.updates.harnesses[id] ?? "notify";
      const before = previous?.agents[id], after = settings.agents[id];
      const old = this.targets.get(id);
      const same = old?.provider === provider && before?.executable === after?.executable && before?.extraArgs === after?.extraArgs;
      if (same && old.state.policy === policy) continue;
      this.releases.invalidate(id);
      const state = same ? { ...old.state, policy } : initial(adapter, policy);
      if (state.status === "checking") {
        state.status = "unknown";
        state.latest = undefined;
        state.checkedAt = undefined;
      }
      const target = { provider, state, path: same ? old.path : undefined, sourceKey: same ? old.sourceKey : undefined };
      this.targets.set(id, target);
      changed = true;
      if (this.timer && policy === "notify") void this.check(target, false);
      else if (same && old.pending && state.installed === null) void this.refreshLocal(id);
    }
    if (changed && previous) this.changed(this.list());
  }

  start() {
    const scheduled = () => {
      for (const target of this.targets.values()) if (target.state.policy === "notify") void this.check(target, false);
    };
    this.timer = setInterval(scheduled, 6 * 3600_000).unref();
    scheduled();
  }

  stop() {
    clearInterval(this.timer);
    this.timer = undefined;
    this.targets.clear();
    this.releases.clear();
  }

  private async inspect(target: Target) {
    await refreshServerPath();
    if (this.targets.get(target.state.id) === target) return target.provider.probe(setupTool);
  }

  private publish(target: Target, state: HarnessUpdateTarget) {
    if (this.targets.get(state.id) !== target) return;
    const beyond = state.status === "available" && state.latest && state.testedVersion &&
      (compareRelease(state.latest, state.testedVersion) ?? 0) > 0;
    target.state = HarnessUpdateTarget.parse({ ...state, latestBeyondTested: beyond || undefined });
    this.changed(this.list());
  }

  private check(target: Target, refresh: boolean) {
    return target.pending ??= this.run(target, refresh).finally(() => { target.pending = undefined; });
  }

  private async run(target: Target, refresh: boolean) {
    const { id } = target.state;
    this.publish(target, { ...target.state, status: "checking" });
    try {
      const installation = await this.inspect(target);
      if (this.targets.get(id) !== target) return;
      const state = inspected(target.state, installation);
      target.path = installation?.path;
      target.sourceKey = installation && sourceKey(installation);
      if (installation?.source) this.publish(target, { ...state, status: "checking" });
      const result = await this.releases.lookup(id, installation, refresh);
      this.publish(target, { ...state, status: result.status, latest: result.version, checkedAt: result.checkedAt });
    } catch {
      this.publish(target, { ...target.state, status: "error", latest: undefined });
    }
  }

  /** A user can install, replace or remove the CLI outside Terret. Re-evaluate its route without contacting the feed. */
  async observe(id: string, probe: HarnessProbe) {
    const target = this.targets.get(id);
    if (!target || target.state.installed === null) return;
    if (target.state.installed !== probe.installed || (probe.path && target.path !== probe.path) ||
        (probe.version && target.state.current !== probe.version)) await this.refreshLocal(id);
  }

  /** Terminal exit only warrants local inspection, even with notifications enabled. */
  async refreshLocal(id: string) {
    const old = this.target(id);
    const target = this.reset(old);
    const start = target.state;
    let installation: UpdateInstallation | undefined;
    try { installation = await this.inspect(target); }
    catch {
      if (target.state === start) this.publish(target, { ...start, status: "error" });
      return;
    }
    if (this.targets.get(id) !== target || target.state !== start) return;
    const state = inspected(old.state, installation);
    target.path = installation?.path;
    target.sourceKey = installation && sourceKey(installation);
    if (target.sourceKey && target.sourceKey === old.sourceKey && old.state.latest) {
      state.latest = old.state.latest;
      state.checkedAt = old.state.checkedAt;
      const order = compareRelease(state.current, state.latest);
      if (order !== undefined) state.status = order < 0 ? "available" : "current";
    }
    this.publish(target, state);
  }

  private reset(old: Target): Target {
    const { id, policy } = old.state;
    this.releases.invalidate(id);
    const target = { provider: old.provider, state: initial(this.core.harnesses.get(id)!, policy) };
    this.targets.set(id, target);
    this.changed(this.list());
    return target;
  }

  invalidate(id: string) {
    const old = this.targets.get(id);
    if (!old) return;
    const target = this.reset(old);
    if (this.timer && target.state.policy === "notify") void this.check(target, false);
  }
}
