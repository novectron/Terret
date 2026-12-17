import type { ExtensionAction, ExtensionKind, ExtensionRow, NativeScope } from "@terret/protocol";
import { Button, FormRow } from "../ui/primitives.tsx";

export function ExtensionEntry({ row, projectName, userPreferences, kind, busy, confirming, confirm, change, edit, open, inspect }: {
  row: ExtensionRow; projectName?: string; userPreferences?: boolean; kind: ExtensionKind; busy: boolean; confirming: boolean;
  confirm(row?: ExtensionRow): void; change(action: ExtensionAction): void; edit(row: ExtensionRow): void; open(file: string): void; inspect(row: ExtensionRow): void;
}) {
  const target = userPreferences ? "user" : row.scope as NativeScope;
  if (confirming && row.install && row.source && row.sourceFingerprint) return <FormRow stacked label={"Install " + row.name + " from " + row.source + "?"}
    help={"Plugins can run third-party code. This installs the plugin in " + row.scope + " scope."}>
    <div className="native-setting-line"><Button onClick={() => confirm()}>Cancel</Button>
      <Button variant="filled" disabled={busy} onClick={() => change({ type: "install", id: row.id, name: row.name,
        sourceFingerprint: row.sourceFingerprint!, confirmed: true })}>Confirm install</Button>
    </div>
  </FormRow>;
  const scope = row.scope.charAt(0).toUpperCase() + row.scope.slice(1);
  const status = row.enabled === undefined ? undefined : row.enabled ? "Enabled" : "Disabled";
  const source = kind === "agents" ? (row.scope === "project" ? projectName ?? row.source : row.source) : row.source || row.file;
  return <div className="extension-entry" title={kind === "agents" ? row.file ?? row.description : row.description}>
    <FormRow label={row.name} help={[scope, status, source, row.description].filter(Boolean).join(" · ")}>
      {row.toggle && kind !== "agents" && <Button title={kind === "skills" && userPreferences ? "Change your user preference for this skill" : undefined} disabled={busy} onClick={() => change({ type: "toggle", kind, scope: target,
        id: row.id, enabled: !row.enabled, version: row.version })}>{row.enabled ? "Disable" : "Enable"}</Button>}
      {kind === "plugins" && row.details && <Button disabled={busy} onClick={() => inspect(row)}>Details</Button>}
      {row.install && <Button disabled={busy} onClick={() => confirm(row)}>Install…</Button>}
      {row.agentFile && <Button disabled={busy} onClick={() => edit(row)}>Edit</Button>}
      {kind === "agents" && !row.agentFile && row.file && <Button onClick={() => open(row.file!)}>Open file</Button>}
    </FormRow>
  </div>;
}
