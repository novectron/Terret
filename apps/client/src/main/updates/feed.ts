import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import updater from "electron-updater";

const loopback = "http://127.0.0.1:47831/";

export function packagedFeed(config: string) {
  if (/^provider: generic\s*$/m.test(config) && /^url: (\S+)\s*$/m.exec(config)?.[1] === loopback)
    return {};
  if (!/^provider: github\s*$/m.test(config)) return;
  const owner = /^owner: ([-\w.]+)\s*$/m.exec(config)?.[1];
  const repo = /^repo: ([-\w.]+)\s*$/m.exec(config)?.[1];
  if (owner && repo) return { releases: "https://github.com/" + owner + "/" + repo + "/releases/latest" };
}

export function updateFeed(packaged: boolean, profile: string): { source?: updater.NsisUpdater; releases?: string } {
  if (!packaged && process.env.TERRET_TEST_UPDATES !== "1") return {};
  const source = new updater.NsisUpdater();
  if (!packaged) {
    const file = join(profile, "dev-app-update.yml");
    writeFileSync(file, JSON.stringify({
      provider: "generic", url: loopback, updaterCacheDirName: "terret-test-updater",
    }));
    source.forceDevUpdateConfig = true;
    source.updateConfigPath = file;
    return { source };
  }
  // The updater resolves its provider from app-update.yml. Read only the two
  // GitHub identifiers needed to link to the public release notes.
  const config = readFileSync(join(process.resourcesPath, "app-update.yml"), "utf8");
  const feed = packagedFeed(config);
  return feed ? { source, ...feed } : {};
}
