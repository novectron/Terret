import type { TerretClient } from "@terret/client-sdk";
import type { LastClientPolicy, NeedsYouItem, NotificationSound, SessionSummary, Settings } from "@terret/protocol";

export type TrayStatus = { label: string; icon: "Normal" | "Amber" | "Coral"; running: boolean; policy: LastClientPolicy };
export type DesktopAlert = { sessionId?: string; title: string; body: string; silent: boolean };
type Effects = {
  watching(sessionId: string): boolean;
  notify(alert: DesktopAlert): void;
  play(sound: NotificationSound): void;
  update(status: TrayStatus): void;
  updatePolicy?(policy: Settings["updates"]["app"]): void;
  log(err: unknown): void;
};

/** One observer owns alerts, even while there is no renderer. Snapshots themselves never alert. */
export async function watchActivity(client: TerretClient, settings: Settings, effects: Effects) {
  const sessions = new Map<string, SessionSummary>();
  const needs = new Set<string>();
  let pending: (() => void)[] | undefined = [];
  function update() {
    let working = 0, waiting = 0;
    const parts: string[] = [];
    for (const s of sessions.values()) {
      if (s.stopCause) {
        const title = s.title.length > 64 ? s.title.slice(0, 63) + "…" : s.title;
        parts.push(`${title} stopped · ${s.stopCause}`);
      }
      if (s.pendingRequests || s.status === "awaiting-input") waiting++;
      else if (s.busy || s.status === "working" || s.status === "starting") working++;
    }
    const icon = parts.length ? "Coral" : waiting || needs.size ? "Amber" : "Normal";
    if (working) parts.push(`${working} working`);
    if (waiting) parts.push(`${waiting} waiting for approval`);
    if (needs.size) parts.push(`${needs.size} needing attention`);
    effects.update({ label: parts.join(", ") || "Idle", icon,
      running: !!(working || waiting), policy: settings.server.onLastClientDisconnect });
  }
  function alert(sessionId: string, title: string, body: string) {
    if (effects.watching(sessionId)) return;
    const { enabled, sound } = settings.notifications;
    if (enabled) effects.notify({ sessionId, title, body, silent: sound !== "system" });
    if (sound === "bell" || sound === "drop") effects.play(sound);
  }
  function apply(fn: () => void) {
    if (pending) pending.push(fn);
    else fn();
  }
  function session(s: SessionSummary) {
    if (s.archived) sessions.delete(s.id);
    else sessions.set(s.id, s);
  }
  function need(item: NeedsYouItem) {
    if (item.resolvedAt === null) needs.add(item.id);
    else needs.delete(item.id);
  }
  client.on("session.updated", s => apply(() => {
    const previous = sessions.get(s.id);
    session(s);
    if (!s.archived && s.pendingRequests > (previous?.pendingRequests ?? 0)) alert(s.id, s.title, "Needs your input.");
    update();
  }));
  client.on("session.deleted", ({ sessionId }) => apply(() => { sessions.delete(sessionId); update(); }));
  client.on("session.subagentFinished", ({ sessionId, title, status }) => apply(() => {
    const s = sessions.get(sessionId);
    if (s) alert(s.id, s.title, `Subagent ${status === "failed" ? "failed" : "finished"}: ${title}`);
  }));
  client.on("session.turnFinished", ({ sessionId, stoppedReason }) => apply(() => {
    const s = sessions.get(sessionId);
    if (s?.pendingRequests === 0) alert(s.id, s.title, stoppedReason ? `Stopped: ${stoppedReason}` : "Finished.");
  }));
  client.on("needsYou.updated", item => apply(() => {
    need(item);
    if (item.sessionId && item.resolvedAt === null) alert(item.sessionId, "Needs you", item.summary);
    update();
  }));
  // Removing a project removes its team cards together, without individual resolutions.
  client.on("project.updated", () => apply(() => {
    if (needs.size) void client.request("needsYou.list").then(cards => {
      needs.clear();
      cards.forEach(need);
      update();
    }).catch(effects.log);
  }));
  // The tray can attach to a standalone server from an earlier build.
  effects.updatePolicy?.(settings.updates?.app ?? "notify");
  client.on("settings.changed", next => {
    effects.updatePolicy?.(next.updates?.app ?? "notify");
    apply(() => { settings = next; update(); });
  });
  const [listed, cards] = await Promise.all([client.request("session.list"), client.request("needsYou.list")]);
  listed.forEach(session);
  cards.forEach(need);
  for (const event of pending) event();
  pending = undefined;
  update();
}
