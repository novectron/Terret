import { EventEmitter } from "node:events";
import type { TerretClient } from "@terret/client-sdk";
import { defaultSettings, SessionSummary, type NotificationName, type NotificationOf } from "@terret/protocol";
import { expect, it, vi } from "vitest";
import { watchActivity } from "../src/main/tray-activity.ts";

it.each(["claude", "codex"])("keeps %s status, approvals and finished alerts live after closing the window", async harness => {
  const session = SessionSummary.parse({ id: "s", projectId: "p", harness, title: "Session", cwd: "work", nativeId: null,
    status: "working", settings: { model: null, effort: null, mode: "default", planMode: false }, pendingRequests: 0,
    createdAt: 1, updatedAt: 1, archived: false });
  const events = new EventEmitter();
  const client = { on: events.on.bind(events), request: async (method: string) => method === "session.list" ? [session] : [] };
  const emit = <N extends NotificationName>(method: N, params: NotificationOf<N>) => events.emit(method, params);
  const settings = defaultSettings();
  const watching = vi.fn(() => true), notify = vi.fn(), play = vi.fn(), update = vi.fn();
  await watchActivity(client as unknown as TerretClient, settings, { watching, notify, play, update, log: vi.fn() });
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ label: "1 working", running: true, icon: "Normal" }));
  const finish = (stoppedReason?: string) => emit("session.turnFinished", { sessionId: session.id, stoppedReason });
  emit("settings.changed", { ...settings, notifications: { enabled: true, sound: "bell" } });
  const childFinished = () => emit("session.subagentFinished", { sessionId: session.id, title: "Review", status: "completed" });
  childFinished();
  finish();
  finish("Interrupted");
  expect(play).not.toHaveBeenCalled();
  expect(notify).not.toHaveBeenCalled();
  emit("settings.changed", settings);
  expect(watching).toHaveBeenCalledWith(session.id);

  watching.mockReturnValue(false);
  emit("session.updated", { ...session, pendingRequests: 1 });
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ label: "1 waiting for approval", icon: "Amber" }));
  expect(notify).toHaveBeenCalledExactlyOnceWith({ sessionId: "s", title: "Session", body: "Needs your input.", silent: false });
  const other = { ...session, id: "other", title: "Build", status: "idle" as const };
  emit("session.updated", { ...other, stopCause: "CLI exited" });
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({
    icon: "Coral", label: "Build stopped · CLI exited, 1 waiting for approval", running: true,
  }));
  emit("session.updated", other);
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ icon: "Amber" }));
  finish();
  finish("Interrupted");
  expect(notify).toHaveBeenCalledTimes(1);

  childFinished();
  expect(notify).toHaveBeenLastCalledWith(expect.objectContaining({ body: "Subagent finished: Review" }));
  notify.mockClear();
  emit("session.updated", { ...session, status: "idle", busy: true });
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ label: "1 working", icon: "Normal" }));
  emit("settings.changed", { ...settings, notifications: { enabled: false, sound: "drop" } });
  finish();
  expect(play).toHaveBeenCalledExactlyOnceWith("drop");
  expect(notify).not.toHaveBeenCalled();
  emit("settings.changed", { ...settings, notifications: { enabled: true, sound: "bell" } });
  finish("Usage limit reached");
  expect(notify).toHaveBeenLastCalledWith({ sessionId: "s", title: "Session", body: "Stopped: Usage limit reached", silent: true });
  expect(play).toHaveBeenLastCalledWith("bell");
  emit("settings.changed", { ...settings, notifications: { enabled: true, sound: "off" } });
  finish();
  expect(notify).toHaveBeenLastCalledWith({ sessionId: "s", title: "Session", body: "Finished.", silent: true });
  childFinished();
  expect(notify).toHaveBeenLastCalledWith({ sessionId: "s", title: "Session", body: "Subagent finished: Review", silent: true });
  expect(play).toHaveBeenCalledTimes(2);
  emit("session.deleted", { sessionId: "s" });
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ label: "Idle", running: false }));

  const need = { id: "card", kind: "decision", sessionId: null, teamId: "team", decisionId: "d", createdAt: 1,
    resolvedAt: null, summary: "Review a decision" };
  emit("needsYou.updated", need);
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ icon: "Amber", running: false }));
  emit("needsYou.updated", { ...need, resolvedAt: 2 });
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ icon: "Normal" }));
});
