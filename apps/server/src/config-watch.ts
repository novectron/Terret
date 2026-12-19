import { folderKey } from "@terret/platform";
import { type ConfigWatchRule, type Harness } from "@terret/harness-api";
import { existsSync, watch } from "node:fs";
import type { Logger } from "./log.ts";

type Rule = ConfigWatchRule & { harness: string };

/**
 * Watches harness config on disk and reports which harness changed, debounced,
 * so catalogs (models, skills, MCP) can be refreshed after edits made in the
 * CLIs' own screens.
 */
export class ConfigWatcher {
  private readonly stops: (() => void)[] = [];
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly projects = new Map<string, () => void>();
  private readonly onChange: (harness: string, cwd?: string) => void;

  constructor(rules: Rule[], onChange: (harness: string, cwd?: string) => void, log: Logger, debounceMs = 2000) {
    this.onChange = onChange;
    const dirty = new Map<string, Set<() => boolean | undefined>>();
    const arm = (harness: string, retry: boolean) => {
      clearTimeout(this.timers.get(harness));
      this.timers.set(harness, setTimeout(() => {
        this.timers.delete(harness);
        const pending = dirty.get(harness)!;
        dirty.delete(harness);
        let changed = false;
        for (const check of pending) {
          const result = check();
          if (result !== undefined) pending.delete(check);
          if (result) changed = true;
        }
        if (retry && pending.size) {
          dirty.set(harness, pending);
          arm(harness, false);
        }
        if (changed) onChange(harness);
      }, debounceMs));
    };
    for (const rule of rules) {
      const read = () => {
        try {
          return rule.fingerprint?.();
        } catch {
          // A file may be mid-write. Keep the last readable configuration for comparison.
          return undefined;
        }
      };
      let previous = read();
      const changed = () => {
        if (!rule.fingerprint) return true;
        const current = read();
        if (current === undefined) return;
        if (current === previous) return false;
        previous = current;
        return true;
      };
      const enqueue = () => {
        const pending = dirty.get(rule.harness) ?? new Set();
        pending.add(changed);
        dirty.set(rule.harness, pending);
        arm(rule.harness, true);
      };
      const start = () => {
        try {
          const w = watch(rule.dir, { recursive: rule.recursive, persistent: false }, (_event, filename) => {
            if (filename && rule.match(filename.toString().replaceAll("\\", "/"))) enqueue();
          });
          w.on("error", (err) => log.warn("config watch error", { dir: rule.dir, err: String(err) }));
          this.stops.push(() => w.close());
        } catch (err) {
          log.warn("could not watch config", { dir: rule.dir, err: String(err) });
        }
      };
      if (existsSync(rule.dir)) start();
      else {
        // An asynchronous initial stat can see a newly created directory as the baseline and miss its creation.
        const poll = setInterval(() => {
          if (!existsSync(rule.dir)) return;
          clearInterval(poll);
          start();
          enqueue(); // A settings file may already exist by the time the directory appears.
        }, 1000).unref();
        this.stops.push(() => clearInterval(poll));
      }
    }
  }

  watchProject(adapter: Harness, cwd: string): void {
    if (!adapter.watchProjectSettings) return;
    const key = JSON.stringify([adapter.id, folderKey(cwd)]);
    if (this.projects.has(key)) return;
    this.projects.set(key, adapter.watchProjectSettings(cwd, () => this.onChange(adapter.id, cwd)));
  }

  close(): void {
    for (const stop of this.projects.values()) stop();
    this.projects.clear();
    for (const stop of this.stops) stop();
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
  }
}
