import { updateCount, updateLabel, watchUpdates, type UpdateState } from "../shared/updates.ts";
import type { HarnessUpdateTarget, NativeContext, UpdatePolicy } from "@terret/protocol";
import { TerretClient } from "@terret/client-sdk";
import type { Endpoint } from "../shared/bridge.ts";
import { isAlive } from "./detached-launch.ts";
import { log } from "./desktop-log.ts";
import { dataDir, serverScript } from "./paths.ts";
import { ensureServer, liveServer, matchesBuild, prepareServerUpdate, stopServer } from "./server-launcher.ts";
import { watchActivity, type TrayStatus } from "./tray-activity.ts";
import { DesktopTray, notify, playTone } from "./tray.ts";

/** Keep a single observer through window close/reopen. Only a window can start a replacement server. */
export function trayHost(open: (id?: string) => void, watching: (id: string) => boolean, hasWindow: () => boolean,
  exit: () => void, onStopped: Parameters<typeof ensureServer>[2], updatePolicy?: (policy: UpdatePolicy) => void,
  connected?: (client: TerretClient) => void) {
  let tray: DesktopTray | undefined;
  let endpoint: Awaited<ReturnType<typeof ensureServer>> | undefined;
  let attaching: Promise<Endpoint> | undefined;
  let attachingOnly = false;
  let restoring: Promise<Endpoint> | undefined;
  let observer: TerretClient | undefined;
  let stopped = false;
  let updating: "preparing" | "installing" | undefined;
  let closedWindow = false;
  let retry: NodeJS.Timeout | undefined;

  let app: UpdateState | undefined;
  let appPolicy: UpdatePolicy = "off";
  let targets: HarnessUpdateTarget[] = [];
  let activity: TrayStatus | undefined;

  function render() {
    if (!tray || !activity) return;
    const count = updateCount(app, appPolicy, targets);
    tray.update(count ? { ...activity, label: activity.label + " · " + updateLabel(count),
      icon: activity.icon === "Normal" ? "Amber" : activity.icon } : activity);
  }

  function finish() {
    if (stopped) return;
    stopped = true;
    log("Server stopped; closing the tray");
    clearTimeout(retry);
    tray?.destroy();
    tray = undefined;
    exit();
  }

  function recover() {
    if (stopped || updating || restoring || retry) return;
    if (!hasWindow() && (!endpoint || !isAlive(endpoint.pid))) return finish();
    retry = setTimeout(() => {
      retry = undefined;
      void getEndpoint().catch(log);
    }, 750);
  }

  function lastWindowClosed() {
    if (updating) return;
    closedWindow = true;
    if (observer?.state === "open") void observer.request("desktop.windowClosed").catch(log);
    tray?.lastWindowClosed();
    if (!tray && !attaching) recover();
  }

  function detach() {
    const client = observer;
    observer = undefined;
    client?.close();
    tray?.destroy();
    tray = undefined;
    endpoint = undefined;
  }

  async function attach(attachOnly: boolean) {
    // A restarted server can publish a different port and token.
    endpoint = await ensureServer(dataDir(), serverScript(), onStopped, attachOnly).catch(err => {
      endpoint = undefined;
      throw err;
    });
    const client = new TerretClient({ ...endpoint, client: { kind: "tray", name: "Terret tray" } });
    observer = client;
    client.on("server.stopping", () => { if (observer === client && !updating) finish(); });
    client.onState(state => {
      if (state !== "closed" || observer !== client || stopped) return;
      observer = undefined;
      const wasAttached = !!tray;
      tray?.destroy();
      tray = undefined;
      if (wasAttached) recover();
    });
    try {
      const { settings } = await client.connect();
      connected?.(client);
      tray = new DesktopTray(() => open(), async () => { if (!updating) await client.request("server.shutdown"); }, log);
      log(`Tray attached to server ${endpoint.pid} (desktop ${process.pid})`);
      targets = [];
      activity = { label: "Checking activity…", icon: "Normal", running: true, policy: settings.server.onLastClientDisconnect };
      render();
      void watchUpdates(client, rows => {
        if (observer === client) { targets = rows; render(); }
      }).catch(log);
      // An expensive team snapshot must not hold up the window's own connection.
      void watchActivity(client, settings, {
        watching: id => observer !== client || watching(id), log,
        notify: alert => notify(alert, open), play: sound => void playTone(sound).catch(log),
        update(status) { if (observer === client) { activity = status; render(); } },
        updatePolicy(policy) { if (observer === client) { appPolicy = policy; updatePolicy?.(policy); render(); } },
      }).then(() => {
        if (closedWindow && !hasWindow() && observer === client) lastWindowClosed();
      }).catch(err => { log(err); client.close(); });
      return endpoint;
    } catch (err) {
      client.close();
      throw err;
    }
  }

  function getEndpoint(): Promise<Endpoint> {
    if (updating) return Promise.reject(new Error("Terret is preparing to update."));
    if (stopped) return Promise.reject(new Error("Server is stopping"));
    if (restoring) return restoring;
    const attachOnly = !hasWindow();
    if (attaching) {
      // A newly opened window must check the build even if the standalone tray is still connecting.
      if (attachingOnly && !attachOnly) return attaching.then(getEndpoint, getEndpoint);
      return attaching;
    }
    if (tray && endpoint && (attachOnly || matchesBuild(endpoint))) return Promise.resolve(endpoint);
    clearTimeout(retry);
    retry = undefined;
    detach();
    attachingOnly = attachOnly;
    return attaching = attach(attachOnly).catch(err => {
      // A window shows the startup error until the user chooses Retry or Restore.
      if (!hasWindow()) recover();
      throw err;
    }).finally(() => { attaching = undefined; });
  }

  function cancelUpdate() {
    if (!updating) return;
    updating = undefined;
    if (!tray) recover();
  }

  return {
    getEndpoint,
    setAppUpdate(state: UpdateState) { app = state; render(); },
    cancelUpdate,
    async prepareForUpdate(stopWork: boolean) {
      if (updating || restoring || stopped || attaching || !endpoint || !observer)
        throw new Error("Wait for the server to reconnect before installing.");
      updating = "preparing";
      clearTimeout(retry);
      retry = undefined;
      try {
        const result = await prepareServerUpdate(dataDir(), endpoint, stopWork);
        if (result.accepted) detach();
        else cancelUpdate();
        return result;
      } catch (error) {
        detach();
        cancelUpdate();
        throw error;
      }
    },
    get installing() { return updating === "installing"; },
    allowUpdateQuit() { updating = "installing"; },
    async handoffBackupPath(sessionId: string, backupId: string) {
      if (!observer) throw new Error("Connect to the server to reveal the backup.");
      return (await observer.request("session.handoffBackupPath", { sessionId, backupId })).path;
    },
    async settingsFiles(context: NativeContext, kind?: "agents" | "hooks" | "mcp") {
      if (!observer) throw new Error("Connect to the server to open CLI settings.");
      if (kind === "mcp") return (await observer.request("mcp.config", context)).rows.flatMap(row => row.file ? [row.file] : []);
      if (kind === "hooks") {
        if (!context.sessionId) throw new Error("Choose a session to open its hook settings.");
        return (await observer.request("hooks.list", { ...context, sessionId: context.sessionId })).rows.map(row => row.file);
      }
      const entries = kind === "agents" ? (await observer.request("extensions.list", { ...context, kind })).rows
        : await observer.request("nativeSettings.read", context);
      return entries.map(entry => entry.file);
    },
    restore(replaceStore: () => Promise<void>) {
      if (updating) return Promise.reject(new Error("Terret is preparing to update."));
      if (stopped) return Promise.reject(new Error("Server is stopping"));
      return restoring ??= (async () => {
        await attaching?.catch(() => {});
        clearTimeout(retry);
        retry = undefined;
        // Old observer events must never quit the app or reconnect during file replacement.
        detach();
        const server = await liveServer(dataDir());
        if (server) await stopServer(server, dataDir());
        await replaceStore();
        return attach(false);
      })().finally(() => {
        restoring = undefined;
        if (!tray && !hasWindow()) recover();
      });
    },
    lastWindowClosed,
    beforeQuit(event: { preventDefault(): void }) {
      if (updating) { if (updating === "preparing") event.preventDefault(); return; }
      if (stopped) return;
      if (restoring) { event.preventDefault(); void restoring.then(exit, exit); return; }
      if (tray) { event.preventDefault(); void tray.quit(); }
      else if (attaching || endpoint) {
        event.preventDefault();
        void getEndpoint().then(() => tray?.quit(), err => {
          log(err);
          if (!endpoint || !isAlive(endpoint.pid)) finish();
        });
      }
    },
  };
}
