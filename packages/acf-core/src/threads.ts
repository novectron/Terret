import { isThreadName, sanitizeName } from "@terret/acf-agent";
import { findParticipant, hasPermission } from "./participants.ts";
import type { Store } from "./store.ts";
import { refuse, query, type ActiveActor, type Operation, type Result } from "./types.ts";

type Source = "user" | "agent" | "decision" | "task";
export type Thread = {
  name: string; source: Source; creatorId: string | null; dm: boolean; closed: boolean; planning: boolean; members: string[];
};
type ThreadRow = Omit<Thread, "closed" | "dm" | "planning" | "members"> & { closed: number; dm: number; planning: number; members: string };

// General follows the live roster. A DM keeps both identities even after a participant leaves.
const selectThreads = `
  SELECT t.name, t.source, t.creator_id AS creatorId, t.dm, t.closed, t.planning,
    CASE WHEN t.name = 'general' THEN
      (SELECT json_group_array(id ORDER BY rowid) FROM participants WHERE removed = 0)
    ELSE
      (SELECT json_group_array(m.participant_id ORDER BY m.rowid) FROM thread_members m
       JOIN participants p ON p.id = m.participant_id WHERE m.thread = t.name AND (t.dm = 1 OR p.removed = 0))
    END AS members
  FROM threads t`;

function toThread(row: ThreadRow): Thread {
  return { ...row, dm: row.dm === 1, closed: row.closed === 1, planning: row.planning === 1, members: JSON.parse(row.members) };
}

function findThread(store: Store, name: string): Thread | undefined {
  const row = store.db.prepare(`${selectThreads} WHERE t.name = ?`).get(name) as ThreadRow | undefined;
  return row && toThread(row);
}

function canRead(actor: ActiveActor, thread: Thread): boolean {
  return actor.kind === "user" || (actor.kind === "agent" &&
    (thread.members.includes(actor.id) || (thread.dm && hasPermission(actor.role, "supervise"))));
}

export function insertThread(store: Store, thread: Thread): void {
  store.db.prepare("INSERT INTO threads (name, source, creator_id, dm) VALUES (?, ?, ?, ?)")
    .run(thread.name, thread.source, thread.creatorId, Number(thread.dm));
  const insert = store.db.prepare("INSERT INTO thread_members (thread, participant_id) VALUES (?, ?)");
  for (const id of thread.members) insert.run(thread.name, id);
}

function createGroup(store: Store, name: unknown, members: unknown, source: Source, creatorId: string | null): Result<Thread> {
  if (!isThreadName(name)) return refuse("invalid_args", "Choose a 1–64 character lowercase thread name using a–z, 0–9 and hyphens, starting with a letter or digit. Names cannot be all digits.");
  if (name.startsWith("dm-")) return refuse("reserved_name", "Send a first message to dm-<name> to start a DM.");
  if (findThread(store, name)) return refuse("name_taken", "That thread name is already in use.");
  if (!Array.isArray(members) || ![...members].every(id => typeof id === "string" && id.length > 0)) {
    return refuse("invalid_args", "Supply members as a list of participant ids.");
  }
  const ids = [...new Set<string>(creatorId === null ? members : [creatorId, ...members])];
  if (ids.some(id => findParticipant(store, id)?.removed !== 0)) {
    return refuse("not_found", "Each thread member must be an active participant. See the team roster for participant IDs.");
  }
  const thread = { name, source, creatorId, dm: false, closed: false, planning: false, members: ids };
  insertThread(store, thread);
  store.changed = true;
  return { ok: true, value: thread };
}

/** Decisions and tasks call these in their own creation and completion transactions. */
export function createSourceThread(store: Store, source: "decision" | "task", name: string, members: string[]): Result<Thread> {
  return createGroup(store, name, members, source, null);
}

/** A participant may already have used the generated name for a conversation. */
export function numberedThread(store: Store, source: "decision" | "task", number: number, members: string[]): string {
  while (findThread(store, `${source}-${number}`)) number++;
  const result = createSourceThread(store, source, `${source}-${number}`, members);
  if (!result.ok) throw new Error(result.error.message);
  return result.value.name;
}

export function closeSourceThread(store: Store, source: "decision" | "task", name: string): void {
  store.db.prepare("UPDATE threads SET closed = 1 WHERE name = ? AND source = ?").run(name, source);
}

function dmSlug(name: string): string {
  return name.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase()
    .replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "agent";
}

/** Peers address the other agent by name. Observers need a stable address for the pair. */
function newDmName(store: Store, first: string, second: string): string {
  const parts = [first, second].map(name => dmSlug(name).slice(0, 29).replace(/-$/, "")).sort();
  const base = `dm-${parts.join("--")}`;
  let name = base;
  const taken = store.db.prepare("SELECT 1 FROM threads WHERE name = ?");
  for (let n = 2; taken.get(name); n++) {
    const suffix = `-${n}`;
    name = base.slice(0, 64 - suffix.length) + suffix;
  }
  return name;
}

type Resolution = Result<Thread> & { newDm?: boolean };
const unavailable = () => refuse("not_found", "No visible thread has that name.");

function findDmPeer(store: Store, address: string) {
  // Display names are reserved exactly. Guessing from a transliteration could address someone else.
  const key = sanitizeName(address.slice(3)).toLowerCase();
  return store.db.prepare("SELECT id, display_name, removed FROM participants WHERE name_key = ?").get(key) as
    { id: string; display_name: string; removed: number } | undefined;
}

export function resolveThread(store: Store, actor: ActiveActor, address: unknown, startDm = false): Resolution {
  if (typeof address !== "string" || !address) return refuse("invalid_args", "Supply a thread name.");
  const peer = address.startsWith("dm-") && actor.kind !== "host" ? findDmPeer(store, address) : undefined;
  // A display name can itself look like a pair. Require an explicit destination before publishing.
  if (startDm && actor.kind === "agent" && peer && !peer.removed && peer.id !== actor.id &&
      isThreadName(address) && address.slice(3).includes("--")) {
    return refuse("ambiguous_dm", `Use dm-[${peer.display_name}] to address that participant, or #${address} for the thread by its pair name.`);
  }
  const existing = findThread(store, address.startsWith("#") ? address.slice(1) : address);
  if (existing) return canRead(actor, existing) ? { ok: true, value: existing } : unavailable();
  if (!address.startsWith("dm-") || actor.kind === "host") return unavailable();
  if (startDm && actor.kind === "user") return refuse("forbidden", "DMs are between two agents. Post as the user in a team thread.");

  if (!peer) return refuse("not_found", "Use dm- followed by a teammate's full display name. Mention the user in a team thread.");
  const pairs = store.db.prepare(`${selectThreads} JOIN thread_members peer ON peer.thread = t.name
    WHERE t.dm = 1 AND peer.participant_id = ? ORDER BY t.rowid`).all(peer.id) as ThreadRow[];
  if (actor.kind === "agent") {
    if (peer.id === actor.id) return refuse("forbidden", "Choose a different participant for a DM.");
    const own = pairs.map(toThread).find(thread => thread.members.includes(actor.id));
    if (own) return { ok: true, value: own };
    if (startDm && !peer.removed) {
      const sender = findParticipant(store, actor.id)!;
      return { ok: true, newDm: true, value: {
        name: newDmName(store, sender.display_name, peer.display_name), source: "agent", creatorId: actor.id,
        dm: true, closed: false, planning: false, members: [actor.id, peer.id],
      } };
    }
    if (!hasPermission(actor.role, "supervise")) return unavailable();
  }
  if (!startDm && pairs.length === 1) return { ok: true, value: toThread(pairs[0]!) };
  if (!startDm && pairs.length > 1) {
    return refuse("ambiguous_dm", `Choose the DM by its pair name. The candidates are ${pairs.map(p => p.name).join(", ")}.`);
  }
  return unavailable();
}

function closeThread(store: Store, actor: ActiveActor, address: unknown): Result {
  const result = resolveThread(store, actor, address);
  if (!result.ok) return result;
  const thread = result.value;
  if (thread.name === "general") return refuse("forbidden", "General stays open for the whole project.");
  if (actor.kind !== "user" || thread.source !== "user") {
    return refuse("forbidden", "Choose a thread you created.");
  }
  store.db.prepare("UPDATE threads SET closed = 1 WHERE name = ? AND closed = 0").run(thread.name);
  store.changed = true;
  return { ok: true, value: { ...thread, closed: true, planning: false } };
}

export const threadOps: Record<string, Operation> = {
  "threads.create"(store, actor, { name, members = [], source }) {
    if (actor.kind === "host") return refuse("forbidden", "Create a thread as a participant or the user.");
    if (source !== undefined && source !== actor.kind) return refuse("invalid_args", "The kernel assigns the thread source.");
    return createGroup(store, name, members, actor.kind, actor.kind === "agent" ? actor.id : null);
  },

  "threads.list": query((store, actor) => {
    if (actor.kind === "host") return refuse("forbidden", "List threads as a participant or the user.");
    const rows = store.db.prepare(`${selectThreads} ORDER BY t.rowid`).all() as ThreadRow[];
    const visible = rows.map(toThread).filter(thread => canRead(actor, thread));
    return { ok: true, value: visible };
  }),

  "threads.close": (store, actor, { thread }) => closeThread(store, actor, thread),
};
