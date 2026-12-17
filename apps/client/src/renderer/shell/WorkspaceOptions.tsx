import { useAction } from "../ui/use-action.ts";
import { useDisplayPath } from "../ui/path-display.ts";
import type { HarnessPresentation } from "@terret/protocol";
import { useRequest } from "../state/use-request.ts";
import { errorText } from "../../shared/error-text.ts";
import { Fragment, useState } from "react";
import { type CustomPermissionEditor, type NativePermission, type EffectiveWorkspace,
  type LaunchCatalog, type SessionLaunch, type SessionSettings } from "@terret/protocol";
import { Button, FormRow, Sheet, SheetActions } from "../ui/primitives.tsx";
import { useConnection } from "../state/connection.ts";
import { trustFolder } from "../state/folder-trust.ts";

const lines = (value: string) => value.split(/\r?\n/).map(s => s.trim()).filter(Boolean);

export function WorkspaceFolders({ sessionId, blocked, close }: { sessionId: string; blocked: boolean; close(): void }) {
  const shownPath = useDisplayPath();
  const client = useConnection(s => s.client);
  const [report, setReport] = useState<EffectiveWorkspace & { version: string }>();
  const [folders, setFolders] = useState<Pick<EffectiveWorkspace, "cwd" | "extraRoots">>();
  const { pending: busy, error, setError, act: perform } = useAction();
  useRequest([client, sessionId], () => client ? client.request("session.workspace", { sessionId }) : undefined,
    value => { setReport(value); setFolders({ cwd: value.cwd, extraRoots: value.extraRoots }); }, setError);
  async function choose(kind: "cwd" | "extraRoots") {
    try {
      const path = await window.terret.pickFolder();
      if (!path || !folders || (kind === "cwd" ? folders.cwd === path : folders.extraRoots.includes(path))) return;
      setFolders(current => current && (kind === "cwd" ? { ...current, cwd: path } :
        { ...current, extraRoots: [...new Set([...current.extraRoots, path])] }));
    } catch (err) { setError(errorText(err)); }
  }
  async function save() {
    if (!client || !folders || !report) return;
    await perform(async () => {
      for (const path of new Set([...(folders.cwd !== report.cwd ? [folders.cwd] : []),
        ...folders.extraRoots.filter(path => !report.extraRoots.includes(path))])) {
        if (!await trustFolder(client, path)) return;
      }
      await client.request("session.workspace", { sessionId, folders: { ...folders, version: report.version } });
      close();
    });
  }
  const disabled = blocked || busy || !folders;
  const changed = !!folders && !!report && (folders.cwd !== report.cwd || folders.extraRoots.join("\n") !== report.extraRoots.join("\n"));
  return <Sheet title="Workspace folders" busy={busy} onClose={close}>
    <div className="form-group">
      <FormRow label="Working folder" help={shownPath(folders?.cwd)}><Button disabled={disabled} onClick={() => void choose("cwd")}>Change folder…</Button></FormRow>
      {folders?.extraRoots.map(path => {
        const display = shownPath(path);
        return <FormRow key={path} label="Additional folder" help={display}>
          <Button aria-label={display ? "Remove " + display : "Remove additional folder"} disabled={disabled}
            onClick={() => setFolders({ ...folders, extraRoots: folders.extraRoots.filter(p => p !== path) })}>Remove</Button>
        </FormRow>;
      })}
      <FormRow label="Additional folders"><Button disabled={disabled} onClick={() => void choose("extraRoots")}>Add folder…</Button></FormRow>
      {report?.reportedRoots?.filter(row => row.path !== report.cwd && !report.extraRoots.includes(row.path)).map(row =>
        <FormRow key={row.path + row.source} label={shownPath(row.path) ?? "Reported folder"} help={row.source}>{null}</FormRow>)}
    </div>
    {report?.note && <p className="sheet-note">{report.note}</p>}
    {blocked && <p className="sheet-note">Finish the current work before changing folders.</p>}
    {changed && <p className="sheet-note">Applying grants the CLI access to the selected folders and reloads the chat's workspace context.</p>}
    {error && <p className="sheet-error" role="alert">{error}</p>}
    <SheetActions><Button onClick={close} disabled={busy}>Cancel</Button><Button variant="filled" disabled={disabled || !changed} onClick={() => void save()}>Apply folders</Button></SheetActions>
  </Sheet>;
}

function samePermissionValue(left: unknown, right: unknown) {
  if (left === right) return true;
  return !!left && !!right && typeof left === "object" && typeof right === "object" && !Array.isArray(left) && !Array.isArray(right);
}

export function CustomPermissions({ catalog, editor, settings, close, apply }: {
  catalog?: LaunchCatalog; editor: CustomPermissionEditor; settings: SessionSettings; close(): void; apply(choice: NativePermission): Promise<void>;
}) {
  const current = settings.nativePermission;
  const [profile, setProfile] = useState(current?.kind === "profile" && current.id ? current.id : "");
  const [inherited, setInherited] = useState<Record<string, boolean>>(() =>
    Object.fromEntries(editor.fields.flatMap(field =>
      field.inheritLabel ? [[field.key, current?.kind === "profile" && current[field.key] === undefined]] : [])));
  const [values, setValues] = useState<Record<string, unknown>>(() =>
    Object.fromEntries(editor.fields.map(field => [field.key, current?.[field.key] ?? field.defaultValue])));
  const { pending: busy, error, act: perform } = useAction();

  const allowedFor = (key: string) => catalog?.permissionChoices?.[key];
  const matchChoice = (field: CustomPermissionEditor["fields"][number], value: unknown) =>
    field.choices.find(choice => samePermissionValue(value, choice.value));
  const allowsField = (field: CustomPermissionEditor["fields"][number]) => {
    if (profile && (field.hideWhenProfile || inherited[field.key])) return true;
    const allowed = allowedFor(field.key);
    if (!allowed) return true;
    const matched = matchChoice(field, values[field.key]);
    return allowed.some(candidate => matchChoice(field, candidate)?.id === matched?.id);
  };

  async function save() {
    await perform(async () => {
      const choice: NativePermission = profile
        ? {
          kind: "profile", id: profile,
          ...Object.fromEntries(editor.fields.flatMap(field =>
            !field.hideWhenProfile && !inherited[field.key] ? [[field.key, values[field.key]]] : [])),
        }
        : {
          kind: "custom",
          ...Object.fromEntries(editor.fields.map(field => [field.key, values[field.key]])),
        };
      await apply(choice);
      close();
    });
  }
  return <Sheet title="Custom permissions" busy={busy} onClose={close}>
    <div className="form-group">
      {catalog?.permissionProfiles?.length ? <FormRow label={editor.profileLabel}><select aria-label={editor.profileLabel} value={profile}
        onChange={e => {
          const next = e.target.value;
          setProfile(next);
          if (next) setInherited(Object.fromEntries(editor.fields.flatMap(f => f.inheritLabel ? [[f.key, true]] : [])));
        }}>
        <option value="">{editor.customLabel}</option>
        {catalog.permissionProfiles.map(p => <option key={p.id} value={p.id} disabled={!!p.disabledReason} title={p.disabledReason}>{p.id}</option>)}
      </select></FormRow> : null}
      {editor.fields.map(field => {
        if (profile && field.hideWhenProfile) return null;
        const value = values[field.key];
        const fieldInherited = !!profile && !!inherited[field.key];
        const selected = matchChoice(field, value);
        const allowed = allowedFor(field.key);
        const isAllowed = (choice: CustomPermissionEditor["fields"][number]["choices"][number]) =>
          !allowed || allowed.some(candidate => matchChoice(field, candidate)?.id === choice.id);
        const groupKey = selected?.flagGroup?.key;
        const flags = groupKey && value && typeof value === "object" && !Array.isArray(value)
          ? (value as Record<string, unknown>)[groupKey] : undefined;
        return <Fragment key={field.key}>
          <FormRow label={field.label}><select aria-label={field.label} value={fieldInherited ? "" : (selected?.id ?? "")} onChange={e => {
            if (e.target.value === "" && field.inheritLabel) {
              setInherited(prev => ({ ...prev, [field.key]: true }));
              return;
            }
            if (field.inheritLabel) setInherited(prev => ({ ...prev, [field.key]: false }));
            const choice = field.choices.find(c => c.id === e.target.value);
            if (choice) setValues(prev => ({ ...prev, [field.key]: choice.value }));
          }}>
            {profile && field.inheritLabel && <option value="">{field.inheritLabel}</option>}
            {field.choices.map(choice => <option key={choice.id} value={choice.id} disabled={!isAllowed(choice)}>{choice.label}</option>)}
          </select></FormRow>
          {!fieldInherited && selected?.flagGroup && typeof flags === "object" && flags !== null && !Array.isArray(flags)
            ? Object.entries(flags as Record<string, boolean>).map(([flag, checked]) =>
              <FormRow key={field.key + "." + flag} label={selected.flagGroup!.labels[flag] ?? flag}>
                <input type="checkbox" aria-label={selected.flagGroup!.labels[flag]} checked={checked} disabled={!!allowed}
                  onChange={e => setValues(prev => ({
                    ...prev,
                    [field.key]: { ...((prev[field.key] as Record<string, unknown>) ?? {}), [groupKey!]: { ...flags, [flag]: e.target.checked } },
                  }))} />
              </FormRow>) : null}
        </Fragment>;
      })}
    </div>
    {error && <p role="alert" className="sheet-error">{error}</p>}
    <SheetActions><Button onClick={close} disabled={busy}>Cancel</Button><Button variant="filled" onClick={() => void save()}
      disabled={busy || !editor.fields.every(allowsField)}>Apply permissions</Button></SheetActions>
  </Sheet>;
}

type LaunchField = NonNullable<HarnessPresentation["launchFields"]>[number];

export function SessionLaunchOptions({ harness, fields, value, catalog, close, apply }: {
  harness: string; fields: LaunchField[]; value?: SessionLaunch; catalog?: LaunchCatalog; close(): void; apply(value: SessionLaunch): void;
}) {
  const [launch, setLaunch] = useState<SessionLaunch>(value?.harness === harness ? value : { harness });
  return <Sheet title="Launch options" onClose={close}>
    <div className="form-group">{fields.map(field => <LaunchOption key={field.key} field={field} value={launch[field.key]} catalog={catalog}
      change={next => setLaunch(previous => ({ ...previous, [field.key]: next }))} />)}</div>
    <SheetActions><Button onClick={close}>Cancel</Button><Button variant="filled" onClick={() => { apply(launch); close(); }}>Apply launch options</Button></SheetActions>
  </Sheet>;
}

function LaunchOption({ field, value, catalog, change }: { field: LaunchField; value: unknown; catalog?: LaunchCatalog; change(value: unknown): void }) {
  const { label } = field;
  const text = typeof value === "string" ? value : "";
  const selected = Array.isArray(value) ? value : undefined;
  switch (field.control) {
    case "lines":
      return <LaunchTools label={label} value={selected} onChange={change} />;
    case "multiline":
      return <FormRow label={label} stacked><textarea className="shell-field request-input" aria-label={label}
        value={text} onChange={e => change(e.target.value || undefined)} /></FormRow>;
    case "text": {
      const choices = field.suggestions === "agents" ? catalog?.agents : field.suggestions === "providers" ? catalog?.providers?.map(provider => provider.id) : undefined;
      const list = choices ? "launch-" + field.key : undefined;
      return <FormRow label={label}><input className="shell-field request-input" aria-label={label} value={text} placeholder="CLI default"
        list={list} onChange={e => change(e.target.value || undefined)} />
        {choices && <datalist id={list}>{choices.map(name => <option key={name} value={name} />)}</datalist>}
      </FormRow>;
    }
    case "choices":
      return <>
        <FormRow label={label}><select aria-label={label} value={selected ? "selected" : "default"}
          onChange={e => change(e.target.value === "selected" ? field.choices : undefined)}>
          <option value="default">CLI default</option><option value="selected">Choose sources</option>
        </select></FormRow>
        {selected && field.choices.map(choice => <FormRow key={choice} label={choice}>
          <input type="checkbox" aria-label={choice + " settings"} checked={selected.includes(choice)}
            onChange={e => change(e.target.checked ? [...selected, choice] : selected.filter(item => item !== choice))} />
        </FormRow>)}
      </>;
    case "select": {
      const reported: string[] | undefined = catalog?.[field.source];
      const reason = field.source === "profiles" ? catalog?.profileDisabledReason : undefined;
      const choices = field.choices ?? reported ?? [];
      return <FormRow label={label} help={reason}><select aria-label={label} value={text} disabled={!!reason || !choices.length}
        onChange={e => change(e.target.value || undefined)}>
        <option value="">CLI default</option>{choices.map(choice =>
          <option key={choice} disabled={reported && !reported.includes(choice)}>{choice}</option>)}
      </select></FormRow>;
    }
    case "flags":
      return <LaunchFlags label={label} flags={value as Record<string, boolean> | undefined} choices={catalog?.features} change={change} />;
  }
}

function LaunchFlags({ label, flags = {}, choices, change }: { label: string; flags?: Record<string, boolean>; choices?: string[]; change(value: Record<string, boolean>): void }) {
  const [feature, setFeature] = useState("");
  return <>
    {Object.entries(flags).map(([name, value]) => <FormRow key={name} label={name}>
      <select aria-label={name} value={String(value)} onChange={e => {
        const { [name]: _old, ...rest } = flags;
        change(e.target.value === "" ? rest : { ...rest, [name]: e.target.value === "true" });
      }}><option value="">CLI default</option><option value="true">Enabled</option><option value="false">Disabled</option></select>
    </FormRow>)}
    <FormRow label={label}><select aria-label="Feature flag" value={feature} onChange={e => setFeature(e.target.value)}>
      <option value="">Choose a feature</option>{choices?.filter(name => !Object.hasOwn(flags, name)).map(name => <option key={name}>{name}</option>)}
    </select><Button disabled={!feature} onClick={() => {
      change({ ...flags, [feature]: true }); setFeature("");
    }}>Add</Button></FormRow>
  </>;
}

function LaunchTools({ label, value, onChange }: { label: string; value?: string[]; onChange(value?: string[]): void }) {
  const [draft, setDraft] = useState(value?.join("\n") ?? "");
  return <FormRow label={label} stacked help={value ? "One tool or rule per line." : undefined}>
    <label><input type="checkbox" checked={value !== undefined} onChange={e => onChange(e.target.checked ? lines(draft) : undefined)} /> Set for this chat</label>
    {value && <textarea className="shell-field request-input" aria-label={label} value={draft} onChange={e => { setDraft(e.target.value); onChange(lines(e.target.value)); }} />}
  </FormRow>;
}
