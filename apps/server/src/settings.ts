import { silentLogger, type Logger } from "./log.ts";
import { isAbsolute, resolve } from "node:path";
import { type Harness } from "@terret/harness-api";
import { isFile, isWindowsShim, trustedFile } from "@terret/platform";
import { ErrorCode, RpcError, splitCliArgs, Settings, applySettingsPatch, defaultSettings, type AcpAgent, type SettingsPatch } from "@terret/protocol";
import type { Store } from "@terret/store";

const KEY = "settings";

export function validateAcpCommand({ command }: AcpAgent) {
  if (isWindowsShim(command) || (isAbsolute(command) && (!/\.exe$/i.test(command) || !trustedFile(command))))
    throw new RpcError(ErrorCode.InvalidParams, "Choose a native executable outside Git checkouts or enter a command name.");
}

export class SettingsService {
  prepareAgents?: (next: Settings, previous: Settings) => () => void;
  private current: Settings;
  private readonly listeners = new Set<(s: Settings) => void>();

  private readonly store: Store;

  private readonly harnesses: readonly Pick<Harness, "id" | "resolvesShim">[];

  constructor(store: Store, harnesses: readonly Pick<Harness, "id" | "resolvesShim">[] = [], log: Logger = silentLogger) {
    this.harnesses = harnesses;
    this.store = store;
    const saved = store.getJson(KEY);
    const parsed = Settings.safeParse(saved);
    if (saved !== undefined && !parsed.success) {
      log.warn("stored settings could not be read", { fields: parsed.error.issues.map(issue => issue.path.join(".")) });
    }
    this.current = parsed.success ? parsed.data : defaultSettings();
  }

  get(): Settings {
    return this.current;
  }

  update(patch: SettingsPatch): Settings {
    const next = applySettingsPatch(this.current, patch);
    const exe = patch.editor?.executable;
    if (exe && (!isAbsolute(exe) || !/\.exe$/i.test(exe) || !isFile(exe))) {
      throw new RpcError(ErrorCode.InvalidParams, "Enter the full path to an existing editor executable (.exe).");
    }
    for (const [id, edit] of Object.entries(patch.agents ?? {})) {
      const cli = next.agents[id];
      if (!cli || !edit) continue;
      if (edit.executable !== undefined && cli.executable) {
        if (!trustedFile(cli.executable)) throw new RpcError(ErrorCode.InvalidParams, `Choose the full path to an existing executable file outside Git checkouts. Path: ${cli.executable}`);
        cli.executable = resolve(cli.executable);
        if (isWindowsShim(cli.executable) && !this.harnesses.find(h => h.id === id)?.resolvesShim?.(cli.executable)) {
          throw new RpcError(ErrorCode.InvalidParams, `No executable found behind this shim. Choose the native executable. Path: ${cli.executable}`);
        }
      }
      if (edit.extraArgs !== undefined) {
        try { splitCliArgs(cli.extraArgs); }
        catch (err) { throw new RpcError(ErrorCode.InvalidParams, (err as Error).message); }
      }
    }
    for (const agent of Object.values(patch.acpAgents ?? {})) if (agent?.enabled) validateAcpCommand(agent);
    const apply = patch.acpAgents && this.prepareAgents?.(next, this.current);
    this.store.setJson(KEY, next);
    this.current = next;
    apply?.();
    for (const l of this.listeners) l(this.current);
    return this.current;
  }

  onChange(listener: (s: Settings) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}
