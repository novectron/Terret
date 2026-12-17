import type { Store } from "./store.ts";
import { refuse, type ActiveActor, type Participant, type Permission, type Result, type Role } from "./types.ts";

/** Store the preset once per member. Every permission check uses its current grants. */
const permissionsByRole: Record<Role, readonly Permission[]> = {
  Contributor: ["implement", "review"],
  Implementor: ["implement"],
  Reviewer: ["review"],
  Administrator: ["implement", "review", "supervise"],
  Supervisor: ["supervise"],
};

export function isRole(value: unknown): value is Role {
  return typeof value === "string" && Object.hasOwn(permissionsByRole, value);
}

export function hasPermission(role: Role, permission: Permission): boolean {
  return permissionsByRole[role].includes(permission);
}

function tier(role: Role): number {
  return hasPermission(role, "supervise") ? 2 : 1;
}

type ParticipantRow = { id: string; display_name: string; role: Role; removed: number };

export function toParticipant(row: ParticipantRow): Participant {
  return {
    id: row.id, displayName: row.display_name, role: row.role,
    permissions: [...permissionsByRole[row.role]], removed: row.removed === 1,
  };
}

export function roster(store: Store, includeRemoved = false): Participant[] {
  const rows = store.db.prepare("SELECT id, display_name, role, removed FROM participants WHERE removed = 0 OR ? ORDER BY rowid")
    .all(Number(includeRemoved)) as ParticipantRow[];
  return rows.map(toParticipant);
}

export function findParticipant(store: Store, id: string): ParticipantRow | undefined {
  return store.db.prepare("SELECT id, display_name, role, removed FROM participants WHERE id = ?")
    .get(id) as ParticipantRow | undefined;
}

export function isId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

/** Role proposals use the same two tier checks, including appointments to supervision. */
export function roleChange(store: Store, actor: ActiveActor, id: unknown, role: unknown):
    Result<{ allowed: boolean; participant: Participant; apply: () => void }> {
  if (!isId(id) || !isRole(role)) return refuse("invalid_args", "Supply the participant id and a role preset.");
  const row = findParticipant(store, id);
  if (!row || row.removed) return refuse("not_found", "No active participant has that id.");
  const allowed = actor.kind === "user" ||
    (actor.kind === "agent" && tier(row.role) < tier(actor.role) && tier(role) < tier(actor.role));
  return { ok: true, value: { allowed, participant: toParticipant({ ...row, role }), apply() {
    store.db.prepare("UPDATE participants SET role = ? WHERE id = ? AND role <> ?").run(role, id, role);
  } } };
}
