import { useAction } from "../ui/use-action.ts";
import { useRequest } from "../state/use-request.ts";
import { errorText } from "../../shared/error-text.ts";
import { useState } from "react";
import { HookChange, hookTypeDescriptors, type HookDefinition, type HookDisclosure, type HookInventory, type HookOptionDescriptor, type HookReveal, type HookRow, type NativeContext, type NativeScope } from "@terret/protocol";
import { useConnection } from "../state/connection.ts";
import { Button, FormRow, Sheet, SheetActions } from "../ui/primitives.tsx";
import { openConfigurationCli } from "./cli-terminal.ts";
import { useHarnessInfo, useWorkspace } from "../state/workspace.ts";

type Draft = { scope: NativeScope; event: string; matcher: string; type: HookDefinition["type"];
  values: Record<string, string> };

function optionValue(value: string, format: HookOptionDescriptor["format"]) {
  if (format === "number") return Number(value);
  if (format === "boolean") return value === "true";
  if (format === "names") return value.split(/[,\s]+/).filter(Boolean);
  return value;
}

const reviewText = (row: HookRow) => row.summary || row.kind;

export function HooksSettings({ harness, projectId, sessionId, close }: NativeContext & { sessionId: string; close(): void }) {
  const client = useConnection(s => s.client);
  const cwd = useWorkspace(s => s.sessions[sessionId]?.cwd);
  const [data, setData] = useState<HookInventory>();
  const [draft, setDraft] = useState<Draft>();
  const [selected, setSelected] = useState<HookRow>();
  const [show, setShow] = useState<HookReveal>();
  const [shown, setShown] = useState<HookDisclosure>();
  const [confirmation, setConfirmation] = useState<{ label: string; definitions: string[]; action: HookChange }>();
  const [revision, setRevision] = useState(0);
  const { pending: busy, error, setError, act: perform } = useAction();
  const [note, setNote] = useState("");
  const context = { harness, projectId, sessionId };
  useRequest([client, harness, projectId, sessionId, revision], () => client ? client.request("hooks.list", { harness, projectId, sessionId }) : undefined,
    setData, setError);

  async function change(action: HookChange) {
    if (!client || busy) return;
    await perform(async () => {
      setNote(await client.request("hooks.change", { ...context, change: action }));
      setDraft(undefined);
      setSelected(undefined);
      setShown(undefined);
    });
    setConfirmation(undefined);  setRevision(value => value + 1);
  }

  function select(row?: HookRow) {
    setSelected(row);
    setDraft(undefined);
    setConfirmation(undefined);
    setShown(undefined);
  }

  async function reveal() {
    if (!client || !show || busy) return;
    await perform(async () => {
      const revealed = await client.request("hooks.reveal", { ...context, reveal: show });
      if ("id" in show) setShown(revealed);
      else setConfirmation({ label: "Enable hooks", definitions: revealed.review,
        action: { action: "scope", scope: show.scope, enabled: true, confirmed: true, version: show.version, proof: revealed.proof } });
      setShow(undefined);
    });
  }

  const definition = shown?.definition;
  function inspect(row: HookRow) {
    if (!row.editable || !definition) return;
    const { type, ...options } = definition;
    const values = Object.fromEntries(Object.entries(options).map(([key, value]) => [key, String(value)]));
    setDraft({ scope: row.scope as NativeScope, event: row.event, matcher: row.matcher ?? "", type, values });
  }

  const typeDescriptors = data?.hookTypes ?? (data ? hookTypeDescriptors(data.types) : []);
  const typeDescriptor = (type: Draft["type"]) => typeDescriptors.find(d => d.type === type) ?? hookTypeDescriptors([type])[0]!;

  function review() {
    if (!draft) return;
    setError("");
    const { scope, event, matcher, type, values } = draft;
    const desc = typeDescriptor(type);
    try {
      const definition = { type, ...Object.fromEntries(
        [...desc.fields, ...desc.options].flatMap(({ key, format }) =>
          values[key]?.trim() ? [[key, optionValue(values[key], format)]] : []),
      ) };
      const parsed = HookChange.safeParse({
        action: "save", scope, event, matcher, definition, id: selected?.id, version: selected?.version, proof: shown?.proof, confirmed: true,
      });
      if (!parsed.success) throw new Error(parsed.error.issues[0]?.message ?? "Check the hook definition.");
      setConfirmation({ label: selected ? "Save hook changes" : "Add hook",
        definitions: [JSON.stringify(definition, null, 2)], action: parsed.data });
    } catch (e) { setError(errorText(e)); }
  }

  const scopes = data?.scopes ?? [];
  const controls = useHarnessInfo(harness)?.capabilities.presentation?.hookSettings;
  const reviewInCli = () => {
    if (cwd) void openConfigurationCli(harness, cwd, sessionId, "Review the complete hook definitions in the CLI.")
      .then(close).catch(e => setError(errorText(e)));
  };
  return <>
    {error && <p className="sheet-error" role="alert">{error}</p>}
    {note && <p className="sheet-note" role="status">{note}</p>}
    {!data && !error && <p className="sheet-note" role="status">Loading hooks…</p>}
    {data?.notices.map((notice, index) => <p key={index} className="sheet-note">{notice}</p>)}
    {confirmation && <Sheet title={confirmation.label + "?"} confirm busy={busy} onClose={() => setConfirmation(undefined)}>
      <p className="sheet-text">{confirmation.action.action === "scope" ? "Review the hooks in this project before enabling them."
        : "Review the hook definition before continuing."}</p>
      {confirmation.definitions.map((definition, index) => <pre className="configuration-command selectable" key={index}>{definition}</pre>)}
      <SheetActions><Button variant={confirmation.action.action === "remove" ? "destructive" : "filled"} disabled={busy}
        onClick={() => void change(confirmation.action)}>{confirmation.label}</Button></SheetActions>
    </Sheet>}
    {show ? <section className="form-group">
      <p className="sheet-text">Hook details can contain account details and personal data. Show them on screen?</p>
      <div className="sheet-actions"><Button disabled={busy} onClick={() => setShow(undefined)}>Cancel</Button>
        <Button variant="filled" disabled={busy} onClick={() => void reveal()}>Show details</Button></div>
    </section> : draft ? <form className="form-group" onSubmit={e => { e.preventDefault(); review(); }}>
      <FormRow label="Scope"><select aria-label="Scope" value={draft.scope} disabled={!!selected} onChange={e => setDraft({ ...draft, scope: e.target.value as NativeScope })}>
        {scopes.map(scope => <option key={scope}>{scope}</option>)}</select></FormRow>
      <FormRow label="Event"><select aria-label="Event" value={draft.event} disabled={controls?.lockEventAndMatcher && !!selected}
        onChange={e => setDraft({ ...draft, event: e.target.value })}>{data?.events.map(event => <option key={event}>{event}</option>)}</select></FormRow>
      <FormRow label="Matcher"><input className="shell-field request-input" aria-label="Matcher" placeholder="Any" disabled={controls?.lockEventAndMatcher && !!selected}
        value={draft.matcher} onChange={e => setDraft({ ...draft, matcher: e.target.value })} /></FormRow>
      <FormRow label="Type"><select aria-label="Type" value={draft.type} disabled={definition?.type === "http"}
        onChange={e => {
          const type = e.target.value as Draft["type"];
          if (selected && definition?.type === type) inspect(selected);
          else setDraft({ ...draft, type, values: {} });
        }}>
        {typeDescriptors.filter(desc => desc.type !== "http" || draft.type === "http").map(desc => <option key={desc.type} value={desc.type}>{desc.label}</option>)}</select></FormRow>
      {typeDescriptor(draft.type).fields.map(({ key, label, format }) => {
        const props = { className: "request-input", "aria-label": label, value: draft.values[key] ?? "", spellCheck: false,
          onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setDraft({ ...draft, values: { ...draft.values, [key]: e.target.value } }) };
        return <FormRow key={key} label={label} stacked>
          {format === "multiline" ? <textarea {...props} rows={4} /> : <input {...props} />}
        </FormRow>;
      })}
      {typeDescriptor(draft.type).note && <p className="sheet-note">{typeDescriptor(draft.type).note}</p>}
      <details className="form-group">
        <summary>Hook options</summary>
        {typeDescriptor(draft.type).options.map(({ key, label, format }) => {
          const props = { "aria-label": label, value: draft.values[key] ?? "",
            onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) =>
              setDraft({ ...draft, values: { ...draft.values, [key]: e.target.value } }) };
          const choices = format === "boolean" ? ["true", "false"] : Array.isArray(format) ? format : undefined;
          return <FormRow key={key} label={label}>{choices ? <select {...props}>
            <option value="">Default</option>
            {choices.map(choice => <option key={choice} value={choice}>
              {choice === "true" ? "On" : choice === "false" ? "Off" : choice}</option>)}
          </select> : <input className="request-input" type={format === "number" ? "number" : "text"} step={format === "number" ? "any" : undefined} {...props} />}</FormRow>;
        })}
      </details>
      <div className="sheet-actions"><Button onClick={() => setDraft(undefined)}>Back</Button>
        <Button variant="filled" type="submit" disabled={typeDescriptor(draft.type).fields.some(({ key }) => !draft.values[key]?.trim())}>Review hook</Button></div>
    </form> : selected ? <section className="form-group">
      <Button variant="plain" onClick={() => select()}>Back to hooks</Button>
      <h3 className="form-group-title">{selected.event} · {selected.matcher || "Any match"}</h3>
      <p className="sheet-note">{selected.source} · {selected.enabled ? selected.trust ?? "Enabled" : "Disabled"}</p>
      <pre className="configuration-command selectable">{shown?.review.join("\n") ?? reviewText(selected)}</pre>
      {selected.nativeReview && <p className="sheet-note">Review the complete definition in the CLI before enabling or trusting this hook.</p>}
      <div className="sheet-actions">
        {selected.canShowDetails && !shown && <Button onClick={() =>
          setShow({ id: selected.id, version: selected.version, confirmed: true })}>Show</Button>}
        {selected.editable && definition && <Button onClick={() => inspect(selected)}>Edit</Button>}
        {selected.editable && <Button variant="destructive" disabled={busy} onClick={() => setConfirmation({
          label: "Remove hook", definitions: [reviewText(selected)], action: { action: "remove", id: selected.id, version: selected.version, confirmed: true },
        })}>Remove…</Button>}
        {selected.file && <Button onClick={() => {
          if (selected.file) void window.terret.openSettingsFile(selected.file, context, "hooks").catch(e => setError(errorText(e)));
        }}>Open file</Button>}
        {selected.nativeReview && <Button onClick={reviewInCli}>Review in CLI</Button>}
        {selected.trust && selected.trust !== "managed" && <>
          {!selected.nativeReview && selected.trust !== "trusted" && (selected.canShowDetails
            ? shown && <Button disabled={busy} onClick={() => void change({
              action: "trust", id: selected.id, version: selected.version, confirmed: true, proof: shown.proof,
            })}>Trust hook</Button>
            : <Button onClick={() => setConfirmation({
              label: "Trust hook", definitions: [reviewText(selected)],
              action: { action: "trust", id: selected.id, version: selected.version, confirmed: true },
            })}>Review trust…</Button>)}
          {(selected.enabled || !selected.nativeReview && (!selected.canShowDetails || shown)) && <Button disabled={busy} onClick={() => {
            const action = { action: "toggle" as const, id: selected.id, version: selected.version,
              enabled: !selected.enabled, confirmed: !selected.enabled, proof: shown?.proof };
            if (selected.enabled) void change(action);
            else setConfirmation({ action, label: "Enable hook", definitions: shown?.review ?? [reviewText(selected)] });
          }}>{selected.enabled ? "Disable" : "Enable…"}</Button>}
        </>}
      </div>
    </section> : data && <>
      {data.rows.map(row => <FormRow key={row.id} label={row.event}
        help={[controls?.kindLabels?.[row.kind] ?? typeDescriptors.find(d => d.type === row.kind)?.label ?? row.kind, row.source, row.matcher, row.file && !row.editable && "Read-only"].filter(Boolean).join(" · ")}>
        <Button variant="plain" onClick={() => select(row)}>{row.enabled ? row.trust ?? "Inspect" : "Disabled"}</Button>
      </FormRow>)}
      {data.types.includes("http") && <p className="sheet-note">Add HTTP hooks and configure endpoints and headers in the native settings file.</p>}
      {!data.rows.length && <p className="sheet-note">No hooks reported.</p>}
      <div className="sheet-actions">
        <Button onClick={() => { setError(""); setRevision(value => value + 1); }}>Refresh</Button>
        {!!scopes.length && !!data.events.length && <Button variant="filled" onClick={() =>
          setDraft({ event: data.events[0]!, scope: scopes[0]!, matcher: "", type: data.types[0]!, values: {} })}>Add hook…</Button>}
      </div>
      {controls?.scopeHelp && scopes.map(scope => {
        const disabled = data.disabledScopes?.includes(scope);
        const canEnable = data.reviewableScopes?.includes(scope);
        return <FormRow key={scope} label={scope} help={controls.scopeHelp?.[scope]}>
          {disabled && !canEnable ? <Button onClick={reviewInCli}>Review affected hooks in CLI</Button> : <Button disabled={busy} onClick={() => {
            if (disabled && data.scopeHasDetails && data.reviewVersion)
              setShow({ scope, version: data.reviewVersion, confirmed: true });
            else if (disabled) setConfirmation({ label: "Enable hooks",
              definitions: data.scopeReview?.length ? data.scopeReview : ["No hooks found in the settings files."],
              action: { action: "scope", scope, enabled: true, confirmed: true, version: data.reviewVersion } });
            else void change({ action: "scope", scope, enabled: false, confirmed: false });
          }}>{disabled ? data.scopeHasDetails ? "Show" : "Review and enable…" : "Disable in this scope"}</Button>}
        </FormRow>;
      })}
      {!!data.runs.length && <section>
        <h3 className="form-group-title">Recent runs</h3>
        {data.runs.map((run, index) => <FormRow key={index} label={run.event + " · " + run.outcome}
          help={run.exitCode === undefined ? run.source : `${run.source} ? Exit code ${run.exitCode}`}>{null}</FormRow>)}
      </section>}
    </>}
  </>;
}
