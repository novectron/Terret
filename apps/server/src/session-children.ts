import * as transcriptEvents from "./session-transcript.ts";
import type { HarnessEvent } from "@terret/harness-api";
import { applyItemDelta, withoutSecretAnswers, ErrorCode, RpcError, type SessionView } from "@terret/protocol";
import type { Entry, SessionCore } from "./session-core.ts";
import * as registry from "./harness-registry.ts";

export function childOwner(core: Pick<SessionCore, "entries">, child: Pick<SessionView["children"][number], "subagent" | "ownerNativeId">) {
  return [...core.entries.values()].find(e => e.summary.harness === child.subagent?.harness &&
    e.summary.nativeId === child.ownerNativeId && !e.goingOffline && !e.summary.archived && !e.summary.nativeGone);
}

export async function stopChild(core: Pick<SessionCore, "entries" | "entry" | "view">, sessionId: string, childId: string, stopId: string): Promise<void> {
  const entry = core.entry(sessionId);
  const child = core.view(entry).children.find(c => c.id === childId);
  const live = child?.subagent ? childOwner(core, child)?.live : entry.live;
  if (entry.goingOffline || !live?.stopChild || child?.stopId !== stopId) {
    throw new RpcError(ErrorCode.Conflict, "This task is no longer running");
  }
  await live.stopChild(childId, stopId);
}

export async function restoreChildHistory(core: Pick<SessionCore, "entries" | "repos" | "log" | "harnesses" | "view" |
  "publicSummary" | "notifyClient" | "publishSummary">, entry: Entry, nativeId: string) {
  const view = core.view(entry);
  const parents = view.items.filter(i => i.kind === "tool" && i.tool === "subagent");
  const detached = view.children.filter(c => c.detached);
  if (!detached.length && !parents.some(i => !view.children.some(c => c.parentItemId === i.id))) return;
  const { id, cwd, harness } = entry.summary;
  try {
    const own = detached.filter(child => child.subagent?.harness === harness && child.ownerNativeId === nativeId);
    const histories = parents.length || own.length ? await registry.harness(core, harness).history?.readChildren?.({ cwd: entry.summary.settings.transcriptCwd ?? cwd, nativeId, harness }, parents, own) ?? [] : [];
    const owners = new Set(detached.filter(child => !own.includes(child)).map(child => childOwner(core, child)));
    for (const owner of owners) {
      if (!owner?.summary.nativeId) continue;
      const target = { ...owner.summary, nativeId: owner.summary.nativeId };
      const children = detached.filter(child => child.ownerNativeId === target.nativeId && child.subagent?.harness === target.harness);
      histories.push(...await registry.harness(core, target.harness).history?.readChildren?.({ ...target, cwd: target.settings.transcriptCwd ?? target.cwd }, [], children) ?? []);
    }
    if (!histories.length || core.entries.get(id) !== entry || entry.live || entry.starting || entry.historyAction ||
      entry.goingOffline || entry.summary.nativeId !== nativeId || entry.view !== view) return;
    const children = new Map(view.children.map(child => [child.id, child]));
    const restored: SessionView["children"] = [];
    for (const history of histories) {
      const old = children.get(history.id);
      if (old && !old.detached) continue;
      const items = new Map(old?.items.map(item => [item.id, item]));
      for (const item of history.items) {
        const saved = items.get(item.id);
        if (saved && item.status === "in_progress" && (saved.status !== "in_progress" ||
          "text" in saved && "text" in item && !item.text.startsWith(saved.text))) continue;
        items.set(item.id, item);
      }
      const child = { ...old, ...history, startedAt: history.startedAt ?? old?.startedAt,
        detached: history.status === "in_progress" ? true as const : undefined, stopId: undefined, items: [...items.values()] };
      children.set(child.id, child);
      restored.push(child);
    }
    if (!restored.length) return;
    core.repos.transaction(() => { for (const child of restored) core.repos.items.saveChildHistory(id, child); });
    entry.view = { ...view, children: [...children.values()] };
    transcriptEvents.sendSnapshot(core, entry);
  } catch (err) {
    core.log.warn("could not read native child history", { sessionId: id, err: String(err) });
  }
}

export function persistChildEvent(core: SessionCore, entry: Entry, previous: SessionView,
  event: Extract<HarnessEvent, { type: "child.item" | "child.updated" }>) {
  const id = entry.summary.id;
  const childId = event.type === "child.item" ? event.childId : event.child.id;
  try {
    if (event.type === "child.updated") {
      if (event.child.rootTurnId && entry.transcript.rewoundTurns?.has(event.child.rootTurnId)) return;
      const child = event.child;
      const owner = child.subagent && childOwner(core, child);
      event = { ...event, child: { ...child, lastReportedAt: Date.now(),
        stopId: child.subagent && !owner?.live?.stopChild ? undefined : child.stopId,
        forkId: owner && (!owner.live || owner.live.fork) ? child.forkId : undefined } };
      core.repos.items.saveChild(id, event.child);
    } else {
      const child = previous.children.find(c => c.id === childId);
      if (!child) return;
      const change = event.event;
      if ("item" in change) {
        const item = withoutSecretAnswers(change.item);
        event = { ...event, event: { ...change, item } };
        core.repos.items.saveChildItem(id, childId, item);
      } else if (child.subagent) {
        const item = child.items.find(i => i.id === change.itemId);
        if (item) core.repos.items.saveChildItem(id, childId, applyItemDelta(item, change));
      }
    }
  } catch (err) {
    core.log.warn("could not persist child event", { sessionId: id, childId, err: String(err) });
    return;
  }
  return event;
}
