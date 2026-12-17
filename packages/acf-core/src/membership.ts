import { refreshParticipantWork } from "./claims.ts";
import { participantRemoved } from "./decisions.ts";
import { findParticipant, isRole, isId, roster, toParticipant } from "./participants.ts";
import { query, refuse, type Operation } from "./types.ts";
import { isReservedName, sanitizeName } from "@terret/acf-agent";

export const participantOps: Record<string, Operation> = {
  "participants.add"(store, actor, args) {
    if (actor.kind !== "user" && actor.kind !== "host") {
      return refuse("forbidden", "Only the user or host can add a participant.");
    }
    const { id, displayName, userName, role = "Contributor" } = args;
    if (!isId(id) || typeof displayName !== "string" || typeof userName !== "string" || !isRole(role)) {
      return refuse("invalid_args", "Supply an id, displayName, userName and an optional role preset.");
    }
    const name = sanitizeName(displayName);
    if (!name) return refuse("invalid_args", "Choose a nonempty display name.");
    if (isReservedName(name, userName)) return refuse("reserved_name", "That display name is reserved.");
    if (findParticipant(store, id)) return refuse("id_taken", "That participant id is already in the team's records.");

    // Use the same Unicode lowercase comparison as isReservedName, including for removed members.
    const nameKey = name.toLowerCase();
    if (store.db.prepare("SELECT 1 FROM participants WHERE name_key = ?").get(nameKey)) {
      return refuse("name_taken", "A current or former participant already has that display name.");
    }
    store.db.prepare("INSERT INTO participants (id, display_name, name_key, role) VALUES (?, ?, ?, ?)")
      .run(id, name, nameKey, role);
    store.db.prepare("UPDATE team_identity SET user_name = ? WHERE singleton = 1").run(sanitizeName(userName) || "User");
    store.checkDelivery(id);
    refreshParticipantWork(store, id);
    store.membershipChanged = store.progressed = true;
    return { ok: true, value: toParticipant({ id, display_name: name, role, removed: 0 }) };
  },

  "participants.remove"(store, actor, args) {
    if (actor.kind !== "user" && actor.kind !== "host") {
      return refuse("forbidden", "Only the user or host can remove a participant.");
    }
    if (!isId(args.id)) return refuse("invalid_args", "Supply the participant id.");
    const row = findParticipant(store, args.id);
    if (!row) return refuse("not_found", "No participant has that id.");
    if (!row.removed) {
      store.db.prepare("UPDATE participants SET removed = 1 WHERE id = ?").run(row.id);
      store.emit("participant.removed", { participantId: row.id });
      participantRemoved(store, row.id);
      refreshParticipantWork(store, row.id);
      store.membershipChanged = store.progressed = true;
    }
    return { ok: true, value: toParticipant({ ...row, removed: 1 }) };
  },

  "participants.list": query((store, actor, args) => {
    return { ok: true, value: roster(store, actor.kind === "user" && args.includeRemoved === true) };
  }),

  "participants.get": query((store, _actor, args) => {
    if (!isId(args.id)) return refuse("invalid_args", "Supply the participant id.");
    const row = findParticipant(store, args.id);
    if (!row) return refuse("not_found", "No participant has that id.");
    return { ok: true, value: toParticipant(row) };
  }),
};
