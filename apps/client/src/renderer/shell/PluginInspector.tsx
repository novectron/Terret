import { useHarnessInfo } from "../state/workspace.ts";
import { useRequest } from "../state/use-request.ts";
import { useState } from "react";
import type { ExtensionAction, ExtensionRow, NativeContext, NativeScope, PluginDetails } from "@terret/protocol";
import { useConnection } from "../state/connection.ts";
import { Button, DestructiveSheet, FormRow } from "../ui/primitives.tsx";

export function PluginInspector({ harness, projectId, sessionId, row, revision, busy, message, change, onBack }: NativeContext & {
  row: ExtensionRow; revision: number; busy: boolean; message: string; change(action: ExtensionAction): void; onBack(): void;
}) {
  const client = useConnection(s => s.client);
  const [details, setDetails] = useState<PluginDetails>();
  const [values, setValues] = useState<Record<string, string>>({});
  const [removing, setRemoving] = useState(false);
  const [error, setError] = useState("");
  useRequest([client, harness, projectId, sessionId, revision, row.id, row.scope], () => client ? client.request("extensions.inspect", { harness, projectId, sessionId, id: row.id, scope: row.scope }) : undefined,
    value => {
      setDetails(value);
      setValues(Object.fromEntries(value.options.flatMap(option => !option.secret && option.value !== undefined ? [[option.key, option.value]] : [])));
    }, setError);
  const requiresSource = useHarnessInfo(harness)?.capabilities.pluginUpdatesRequireSource;
  const scope = row.scope as NativeScope;
  return <>
    <Button variant="plain" onClick={onBack}>Back to plugins</Button>
    <h3 className="form-group-title">{row.name}</h3>
    {row.source && <p className="sheet-note">{row.source}</p>}
    {error && <p className="sheet-error" role="alert">{error}</p>}
    {message && <p className="sheet-note" role="status">{message}</p>}
    {!details && !error && <p role="status" className="sheet-note">Loading plugin details…</p>}
    {details?.details.map((line, index) => <p className="configuration-detail selectable" key={index}>{line}</p>)}
    {details?.options.map(option => <FormRow key={option.key} label={option.label}
      help={[option.description, option.configured ? "Configured" : undefined].filter(Boolean).join(" · ")} stacked>
      {option.secret ? <span className="sheet-note">{option.configured ? "Credential set" : "Configure this credential in the CLI."}</span> :
        <div className="native-setting-line">
          {option.choices?.length ? <select aria-label={option.label} value={values[option.key] ?? ""} onChange={e =>
            setValues({ ...values, [option.key]: e.target.value })}>
            <option value="" disabled>Choose a value</option>{option.choices.map(value => <option key={value}>{value}</option>)}
          </select> : <input className="shell-field request-input" aria-label={option.label} value={values[option.key] ?? ""} onChange={e =>
            setValues({ ...values, [option.key]: e.target.value })} />}
          <Button disabled={busy || !values[option.key]} onClick={() => change({ type: "pluginConfigure", id: row.id, scope,
            key: option.key, value: values[option.key]!, version: details?.version })}>Save</Button>
        </div>}
    </FormRow>)}
    {row.toggle && row.enabled !== undefined && <div className="sheet-actions">
      {(!requiresSource || row.sourceFingerprint) && <Button disabled={busy} onClick={() =>
        change({ type: "pluginUpdate", id: row.id, scope, sourceFingerprint: row.sourceFingerprint, confirmed: true })}>Update</Button>}
      <Button disabled={busy} onClick={() => setRemoving(true)}>Remove…</Button>
      {removing && <DestructiveSheet title={"Remove plugin " + row.name + "?"} action="Remove" disabled={busy}
        onClose={() => setRemoving(false)} onConfirm={() => change({ type: "pluginRemove", id: row.id, scope, confirmed: true })} />}
    </div>}
  </>;
}
