import type { TerretClient } from "@terret/client-sdk";
import { blankDraft, type DraftChange, DraftSave, mergeDraft, SavedDraft } from "@terret/protocol";
import { errorText } from "../../shared/error-text.ts";
import { draftStore } from "./composer-drafts.ts";

type Field = keyof SavedDraft;
type Edit = DraftSave & { generation: string };
type AttachmentEdits = NonNullable<DraftSave["attachmentEdits"]>;
const pending = new Map<string, Edit>();
const fields = SavedDraft.keyof().options;
const JournalEdit = DraftSave.safeExtend({ generation: SavedDraft.shape.text });
const generationKey = "terret.draftRestoreGeneration";
let generation = "";
const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const journal = "terret.unsavedDraft.";
const checkpoints = new Map<string, { id: string; saved: string }>();
let connection: TerretClient | undefined;
let unsubscribe: (() => void) | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;
let saving: Promise<void> | undefined;
let applying = false;
let reportFailure: (message: string | undefined) => void = () => {};

// Match each occurrence once so adding a duplicate while sending preserves the new chip.
function reuseChips<T>(current: T[] | undefined, incoming: T[] | undefined) {
  const available = new Map<string, T[]>();
  for (const chip of current ?? []) {
    const key = JSON.stringify(chip);
    const matches = available.get(key);
    if (matches) matches.push(chip);
    else available.set(key, [chip]);
  }
  return incoming?.map(chip => available.get(JSON.stringify(chip))?.shift() ?? chip);
}

function apply({ id, draft }: DraftChange) {
  applying = true;
  try {
    const { launch, ...content }: SavedDraft = draft ?? blankDraft;
    const current = draftStore.getState().drafts[id];
    const state = draftStore.getState();
    const nextLaunch = id === "new" ? launch ?? { projectId: null, harness: state.defaultHarness } : state.launch;
    let drafts = state.drafts;
    if (!current || !equal(SavedDraft.parse(current), content)) {
      const known = new Map(current?.attachments.map(a => [a.id, a]));
      const attachments = content.attachments.map(a => {
        const chip = known.get(a.id);
        return chip && equal(chip.part, a.part) ? chip : a;
      });
      drafts = { ...drafts, [id]: { ...content, attachments,
        quotes: reuseChips(current?.quotes, content.quotes),
        terminalSelections: reuseChips(current?.terminalSelections, content.terminalSelections),
        plan: equal(current?.plan, content.plan) ? current?.plan : content.plan,
      } };
    }
    const next = equal(state.launch, nextLaunch) ? state.launch : nextLaunch;
    if (drafts !== state.drafts || next !== state.launch) draftStore.setState({ drafts, launch: next });
  } finally { applying = false; }
}

function schedule(delay = 200) {
  clearTimeout(timer);
  const client = connection;
  if (client?.state === "open") timer = setTimeout(async () => {
    let failure: string | undefined;
    try { await flushDrafts(); }
    catch (err) { failure = errorText(err); }
    if (connection === client) reportFailure(failure);
  }, delay);
}

function combineAttachmentEdits(previous?: AttachmentEdits, next?: AttachmentEdits) {
  if (!next?.length) return previous;
  return [...new Map([...(previous ?? []), ...next].map(edit => [edit.id, edit])).values()];
}

function savedDraft({ drafts, launch }: ReturnType<typeof draftStore.getState>, id: string) {
  return SavedDraft.parse({ ...(drafts[id] ?? blankDraft), launch: id === "new" && launch.harness ? launch : undefined });
}

function changed(id: string, draft: SavedDraft, edited: Field[], attachments: AttachmentEdits) {
  if (!edited.length) return;
  const previous = pending.get(id);
  const dirty = new Set([...(previous?.fields ?? []), ...edited]);
  const attachmentEdits = combineAttachmentEdits(previous?.attachmentEdits, attachments);
  pending.set(id, { id, draft, fields: [...dirty], generation, attachmentEdits });
  schedule();
}

function receive(change: DraftChange) {
  const edit = pending.get(change.id);
  apply(edit ? { id: change.id, draft: mergeDraft(change.draft, edit) } : change);
}

function forgetJournal(id: string) {
  for (const [key, record] of checkpoints) {
    if (record.id !== id) continue;
    if (localStorage.getItem(key) === record.saved) localStorage.removeItem(key);
    checkpoints.delete(key);
  }
}

/** Keep ownership of a dirty value until the server acknowledges this exact edit. */
export async function flushDrafts(): Promise<void> {
  clearTimeout(timer);
  if (saving) {
    await saving;
    if (pending.size) await flushDrafts();
    return;
  }
  const client = connection;
  if (!pending.size) return;
  if (client?.state !== "open") throw new Error("Waiting to save drafts until Terret reconnects.");
  saving = (async () => {
    for (const [id, change] of pending) {
      const saved = await client.request("draft.save", { id, draft: change.draft, fields: change.fields, attachmentEdits: change.attachmentEdits });
      if (connection !== client) return;
      const latest = pending.get(id)!;
      const attachmentEdits = latest.attachmentEdits?.filter(e => !change.attachmentEdits?.includes(e));
      const remaining = latest.fields.filter(field => field === "attachments" && attachmentEdits
        ? attachmentEdits.length > 0 : !change.fields.includes(field) || !equal(latest.draft?.[field], change.draft?.[field]));
      if (remaining.length) pending.set(id, { ...latest, fields: remaining, attachmentEdits });
      else {
        pending.delete(id);
        forgetJournal(id);
      }
      receive(saved);
    }
  })().finally(() => {
    saving = undefined;
    if (pending.size) schedule(2000);
  });
  await saving;
  if (pending.size && connection === client) await flushDrafts();
}

/** Subscribe before taking the snapshot so edits in another window cannot fall between the two. */
export async function connectDrafts(client: TerretClient, restored = "", report: typeof reportFailure = () => {}) {
  unsubscribe?.();
  connection = undefined;
  const arriving = new Map<string, DraftChange>();
  unsubscribe = client.on("draft.changed", change => {
    if (connection !== client) arriving.set(change.id, change);
    else receive(change);
  });
  const rows = await client.request("draft.list");
  // A restore replaces the authority for every draft in this portable profile.
  generation = restored;
  window.localStorage?.setItem(generationKey, generation);
  for (const [id, edit] of pending) {
    if (edit.generation === generation) continue;
    pending.delete(id);
    forgetJournal(id);
  }
  const snapshot = new Map(rows.map(change => [change.id, change]));
  for (const [id, change] of arriving) snapshot.set(id, change);
  for (const id of new Set(["new", ...Object.keys(draftStore.getState().drafts), ...snapshot.keys()])) {
    receive(snapshot.get(id) ?? { id, draft: null });
  }
  connection = client;
  reportFailure = report;
  if (pending.size) schedule(0);
}

/** Only an unacknowledged close needs the portable profile as an offline outbox. */
export function watchDrafts() {
  generation = localStorage.getItem(generationKey) ?? "";
  const keys = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i));
  for (const key of keys) {
    if (!key?.startsWith(journal)) continue;
    const saved = localStorage.getItem(key)!;
    let data: unknown;
    try { data = JSON.parse(saved); }
    catch { localStorage.removeItem(key); continue; }
    const entry = JournalEdit.safeParse(data);
    if (!entry.success || entry.data.generation !== generation) {
      localStorage.removeItem(key);
      continue;
    }
    const change = entry.data;
    checkpoints.set(key, { id: change.id, saved });
    const previous = pending.get(change.id);
    const draft = mergeDraft(previous?.draft ?? null, change);
    const dirty = new Set([...(previous?.fields ?? []), ...change.fields]);
    const attachmentEdits = combineAttachmentEdits(previous?.attachmentEdits, change.attachmentEdits);
    const edit = { id: change.id, draft, fields: [...dirty], generation, attachmentEdits };
    pending.set(change.id, edit);
    apply(edit);
  }
  draftStore.subscribe((state, prior) => {
    const { drafts: next } = state, { drafts: previous } = prior;
    if (applying) return;
    const launchChanged = state.launch !== prior.launch;
    if (next === previous && !launchChanged) return;
    for (const id of new Set([...Object.keys(next), ...Object.keys(previous), ...(launchChanged ? ["new"] : [])])) {
      if (next[id] === previous[id] && !(id === "new" && launchChanged)) continue;
      const before = savedDraft(prior, id), after = savedDraft(state, id);
      const edited = fields.filter(field => !equal(before[field], after[field]));
      const attachmentEdits: AttachmentEdits = [];
      if (edited.includes("attachments")) {
        const old = new Map(before.attachments.map(a => [a.id, a]));
        for (const value of after.attachments) {
          const id = value.id;
          if (!equal(old.get(id), value)) attachmentEdits.push({ id, value });
          old.delete(id);
        }
        for (const id of old.keys()) attachmentEdits.push({ id, value: null });
      }
      changed(id, after, edited, attachmentEdits);
    }
  });
  const checkpoint = () => {
    for (const [id, change] of pending) {
      // Separate keys let two offline windows checkpoint independent fields atomically.
      for (const field of change.fields) {
        for (const attachment of field === "attachments" && change.attachmentEdits ? change.attachmentEdits : [undefined]) {
          const key = journal + id + "." + field + (attachment ? "." + attachment.id : "");
          const draft = attachment ? blankDraft : { ...blankDraft, [field]: (change.draft ?? blankDraft)[field] };
          const saved = JSON.stringify({ id, draft, fields: [field], generation: change.generation,
            attachmentEdits: attachment && [attachment] });
          localStorage.setItem(key, saved);
          checkpoints.set(key, { id, saved });
        }
      }
    }
  };
  window.terret.onCloseWindow(async () => {
    try { await flushDrafts(); }
    catch { checkpoint(); }
  });
  // A reload or a final keystroke after the close receipt still has a synchronous checkpoint.
  window.addEventListener("beforeunload", checkpoint);
}
