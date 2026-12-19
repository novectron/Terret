import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import type { Item, MemoryChange } from "@terret/protocol";
import { projectForSession } from "./projects.ts";
import { projectMemory } from "./project-memory.ts";
import type { Router } from "./router.ts";
import type { SessionCore } from "./session-core.ts";

type Card = Extract<Item, { kind: "memory_change" }>;

export function notesFor(core: SessionCore, id: string) {
  const entry = core.entry(id);
  const project = projectForSession(core, entry.summary.projectId);
  if (entry.goingOffline) throw new Error("Chat is closing.");
  return projectMemory(dirname(core.chatsDir), project.id);
}

export function memoryMode(core: SessionCore, id: string) {
  const settings = core.integrationSettings();
  if (!settings.enabled || settings.projectMemory === "off") return "off";
  return core.repos.reviews.get(id) ? "read" : settings.projectMemory;
}

function apply(core: SessionCore, id: string, card: Card) {
  const entry = core.entry(id);
  const recovering = card.state === "applying";
  if (!recovering) core.apply(entry, { type: "item.updated", item: { ...card, state: "applying" } });
  notesFor(core, id).apply(card.change, recovering);
  core.apply(entry, { type: "item.updated", item: { ...card, state: "saved" } });
}

export function submitMemory(core: SessionCore, id: string, change: MemoryChange) {
  const entry = core.entry(id);
  const mode = memoryMode(core, id);
  const turnId = core.view(entry).activeTurnId;
  if (!turnId || mode === "off" || mode === "read") throw new Error("Memory changes unavailable.");
  const now = Date.now();
  const card: Card = { kind: "memory_change", id: randomUUID(), projectId: entry.summary.projectId,
    change, state: "pending", turnId, startedAt: now, completedAt: now, status: "completed" };
  core.apply(entry, { type: "item.completed", item: card });
  if (mode === "propose") return { status: "pending" };
  apply(core, id, card);
  return { status: "saved", id: change.id };
}

export function registerMemory(router: Router, core: SessionCore) {
  router.handle("memory.list", p => notesFor(core, p.sessionId).list())
    .handle("memory.read", p => notesFor(core, p.sessionId).read(p.id))
    .handle("memory.save", ({ sessionId, note }) => {
      const notes = notesFor(core, sessionId);
      const change = notes.change(note, note.id && note.version ? { id: note.id, version: note.version } : undefined);
      notes.apply(change);
      return notes.read(change.id);
    })
    .handle("memory.delete", p => {
      const notes = notesFor(core, p.sessionId);
      notes.apply(notes.change(null, p));
      return { ok: true as const };
    })
    .handle("memory.review", ({ sessionId, id, action, edit, reviewedVersion }) => {
      const entry = core.entry(sessionId);
      const notes = notesFor(core, sessionId);
      const card = core.view(entry).items.find(i => i.id === id);
      if (card?.kind !== "memory_change" || card.projectId !== entry.summary.projectId ||
          !["pending", "applying"].includes(card.state)) throw new Error("This proposal is no longer available.");
      if (action === "dismiss") {
        core.apply(entry, { type: "item.updated", item: { ...card, state: "dismissed" } });
        return { conflict: null };
      }
      const mode = memoryMode(core, sessionId);
      if (mode === "read" || mode === "off") throw new Error("Memory changes are disabled.");
      const change = { ...card.change };
      if (edit && change.after && card.state === "pending") change.after = edit;
      if (change.before && card.state === "pending") {
        const current = notes.read(change.id);
        if (current.version !== change.before.version && reviewedVersion !== current.version) return { conflict: current };
        change.before = current;
      }
      apply(core, sessionId, { ...card, change });
      return { conflict: null };
    });
}
