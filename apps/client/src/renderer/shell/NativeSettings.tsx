import { nativeOptions } from "../state/composer-adapters.ts";
import { useAction } from "../ui/use-action.ts";
import { PrivatePath } from "../ui/Disclosure.tsx";
import { useRequest } from "../state/use-request.ts";
import { errorText } from "../../shared/error-text.ts";
import { displayPath, useHomeDir } from "../ui/path-display.ts";
import { CHATS_PROJECT_ID, selectedModel,
  type NativeContext, type NativeEdit, type NativeKey, type NativeLayer, type NativeSettingDescriptor, type SessionSummary } from "@terret/protocol";
import { useState } from "react";
import type { ExtensionKind } from "@terret/protocol";
import { Extensions } from "./Extensions.tsx";
import { useConnection } from "../state/connection.ts";
import { useCatalog, useWorkspace } from "../state/workspace.ts";
import { Button, FormRow, PathText, Sheet } from "../ui/primitives.tsx";
import { Presets } from "./Presets.tsx";
import { HooksSettings } from "./HooksSettings.tsx";
import { McpSettings } from "./McpSettings.tsx";
import "./configuration.css";
import { ConnectionBanner } from "./ConnectionBanner.tsx";

type Section = "settings" | "hooks" | "mcp" | "apps" | "presets" | ExtensionKind;
export function NativeSettings({ harness, session, initialSection = "settings", close, onResource, onPreset }: {
  harness: string; session?: SessionSummary; initialSection?: Section; close(): void;
  onResource?(server: string, name: string): void; onPreset?(text: string): void;
}) {
  const projects = useWorkspace(s => s.projects);
  const userCwd = useConnection(s => s.server?.dataDir);
  const info = useWorkspace(s => s.harnesses.find(h => h.id === harness));
  const [selectedProject, setProject] = useState("");
  const added = projects.filter(p => p.id !== CHATS_PROJECT_ID && !p.discovered);
  const project = session ? projects.find(p => p.id === session.projectId) : added.find(p => p.id === selectedProject);
  const projectId = session ? "" : project?.id ?? "";
  const cwd = session?.cwd ?? project?.path;
  const [section, setSection] = useState<Section>(initialSection);
  const solo = session && !session.team && !session.teamMember && !session.archived && !session.nativeGone;
  const context = { harness, projectId: session ? undefined : projectId || undefined, sessionId: session?.id };
  return <Sheet title={(info?.displayName ?? harness) + " settings"} onClose={close} status={<ConnectionBanner />}>
    {session ? <p className="sheet-note"><PrivatePath path={session.cwd} /></p> : <div className="form-group">
      <FormRow label="Project"><select aria-label="Project" value={projectId} onChange={e => setProject(e.target.value)}>
        <option value="">User settings</option>
        {added.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
      </select></FormRow>
    </div>}
    <div className="native-settings">
      {info?.capabilities.extensions && <FormRow label="Section"><select aria-label="Settings section" value={section} onChange={e => setSection(e.target.value as typeof section)}>
        <option value="settings">Settings files</option><option value="agents">Subagents</option><option value="plugins">Plugins</option><option value="skills">Skills</option>
        {solo && <option value="hooks">Hooks</option>}{(!session || solo) && <option value="mcp">MCP servers</option>}
        {solo && info?.capabilities.webConnectors && <option value="apps">Web connectors</option>}
        {info?.capabilities.presets && <option value="presets">Presets</option>}
      </select></FormRow>}
      {section === "settings" ? <SettingsLayers key={harness + projectId} nativeSettings={info?.nativeSettings} harness={harness} projectId={projectId || undefined}
        cwd={cwd ?? ""} session={session} /> : section === "hooks" ? solo && <HooksSettings {...context} sessionId={session!.id} close={close} /> :
      section === "mcp" || section === "apps" ? <McpSettings key={harness + projectId + section} {...context} webOnly={section === "apps"}
        onResource={onResource} /> : section === "presets" ? <Presets {...context} onPreset={onPreset} /> : <Extensions key={harness + projectId + section} kind={section} harness={harness} sessionId={session?.id} projectName={project?.name}
        projectId={projectId || undefined} cwd={cwd ?? userCwd ?? ""} close={close} />}
    </div>
  </Sheet>;
}

function SettingsLayers({ nativeSettings, harness, projectId, cwd, session }: NativeContext & { nativeSettings?: Record<string, NativeSettingDescriptor>; cwd: string; session?: SessionSummary }) {
  const fields = Object.keys(nativeSettings ?? {});
  const client = useConnection(s => s.client);
  const home = useHomeDir();
  const label = (key: string) => {
    if (nativeSettings?.[key]) return nativeSettings[key].label;
    const dot = key.indexOf(".");
    const prefix = dot > 0 ? nativeSettings?.[key.slice(0, dot)]?.valueLabelPrefix : undefined;
    return prefix ? prefix + key.slice(dot + 1) : key;
  };
  const shownPath = (file: string, scope?: string) => scope === "project" || scope === "local" ? file : home ? displayPath(file, home) : "…";
  const catalog = useCatalog(harness, cwd)?.catalog ?? null;
  const [layers, setLayers] = useState<NativeLayer[]>();
  const [file, setFile] = useState("");
  const [loading, setLoading] = useState(false);
  const { pending, act: perform } = useAction();
  const busy = loading || pending;
  const [error, setError] = useState("");
  const [feedback, setFeedback] = useState<{ key: string; text: string }>();
  const [revision, setRevision] = useState(0);
  const [modelId, setModelId] = useState(session?.settings.model ?? undefined);
  const model = selectedModel(catalog, modelId);
  const effortModel = modelId ?? model?.resolvedModel ?? model?.id ?? "";
  const layer = layers?.find(l => l.file === file && l.version);
  const configured = selectedModel(catalog, typeof layer?.values.model === "string" ? layer.values.model : undefined);
  useRequest([client, harness, projectId, session?.id, revision], () => {
    if (!client) return;
    setLoading(true); setError("");
    return client.request("nativeSettings.read", { harness, projectId, sessionId: session?.id });
  },
    data => { setLayers(data); setLoading(false); }, message => { setError(message); setLayers(undefined); setLoading(false); });

  async function save(key: NativeKey, value: string | null, ruleAction?: NativeEdit["ruleAction"]) {
    if (!client || !layer?.version || !layer.scope || busy) return;
    const { scope, version } = layer;
    await perform(async () => {
      const result = await client.request("nativeSettings.write", { harness, projectId, sessionId: session?.id, edit: {
        key, value, ruleAction, scope, version, file,
        ...(nativeSettings?.[key]?.modelScoped && { model: effortModel }),
      } });
      setFeedback({ key, text: result.message });
    }, e => { setFeedback({ key, text: errorText(e) }); });
    setRevision(r => r + 1);
  }

  const open = (path: string) => { void window.terret.openSettingsFile(path, { harness, projectId, sessionId: session?.id }).catch(err => setError(errorText(err))); };
  return <>
    <FormRow label="File to edit"><select aria-label="File to edit" disabled={busy} value={layer ? file : ""} onChange={e => {
      setFile(e.target.value); setFeedback(undefined);
    }}>
      <option value="">View all scopes</option>
      {layers?.filter(l => l.version && l.scope).map(l => <option key={l.file} value={l.file}>{l.label}</option>)}
    </select></FormRow>
    {layer ? <>
      <FormRow label={layer.label} help={shownPath(file, layer.scope)}><Button onClick={() => open(file)}>Open file</Button></FormRow>
      {(layer.editableKeys ?? fields).map(key => {
        const field = nativeSettings?.[key];
        const modelScoped = field?.modelScoped;
        const readOnly = layer.scope === "user" && field?.readOnlyInUser;
        if (modelScoped && layer.scope !== "user" || readOnly && !layer.values[key]) return null;
        const sourceKey = modelScoped ? key + "." + (model?.resolvedModel || effortModel) : key;
        const overridden = layer.overridden[sourceKey];
        const options = nativeOptions(field, configured, modelScoped ? model : undefined);
        return <FormRow key={key} stacked label={label(key)} help={overridden ? "Overridden by " + overridden : undefined}>
          {modelScoped && <input aria-label="Model for effort default" list="native-models" placeholder="Choose a model"
            className="shell-field request-input" disabled={busy} value={effortModel} onChange={e => setModelId(e.target.value)} />}
          {readOnly ? <span>{layer.values[key]}</span> :
            <SettingInput key={[file, layer.version, revision, sourceKey].join("|")} title={label(key)} rules={field?.rules} value={layer.values[sourceKey]} options={options}
              list={field?.choices === "models" ? "native-models" : field?.choices === "outputStyles" ? "native-styles" : undefined}
              disabled={busy || !!modelScoped && !effortModel}
              clearable={!modelScoped} save={(v, action) => void save(key, v, action)} />}
          {feedback?.key === key && <span className="form-help" role="status">{feedback.text}</span>}
        </FormRow>;
      })}
      <datalist id="native-models">{catalog?.models.map(m => <option key={m.id} value={m.resolvedModel || m.id}>{m.label}</option>)}</datalist>
      <datalist id="native-styles">{catalog?.outputStyles?.map(s => <option key={s} value={s} />)}</datalist>
    </> : layers?.map((l, index) => <section key={index}>
      <h3 className="form-group-title">{l.scope === "project" ? "Project" : l.label}</h3>
      <div className="form-group">{Object.entries(l.values).map(([key, value]) => <FormRow key={key} label={label(key)}
        help={l.overridden[key] && (l.kind === "effective" ? "From " : "Overridden by ") + l.overridden[key]}>
        <span className="native-setting-value selectable">{Array.isArray(value) ? value.join("\n") || "None" : value}</span>
      </FormRow>)}
        {l.file && <div className="scope-file">
          <div className="form-help"><PathText path={shownPath(l.file, l.scope)} /></div>
          {l.note && <p className="sheet-note">{l.note}</p>}
          <Button onClick={() => open(l.file!)}>Open file</Button>
        </div>}
        {!Object.keys(l.values).length && !l.note && <p className="scope-file sheet-note">No defaults set here.</p>}
        {!l.file && l.note && <p className="scope-file sheet-note">{l.note}</p>}
      </div>
    </section>)}
    {!layer && feedback && <p role="status" className="sheet-note">{feedback.text}</p>}
    {busy && <p role="status" className="sheet-note">Updating settings…</p>}
    {error && <p role="alert" className="sheet-error">{error}</p>}
    <Button disabled={busy} onClick={() => setRevision(r => r + 1)}>Refresh</Button>
  </>;
}

function SettingInput({ title, rules, value, options, list, disabled, clearable, save }: {
  title: string; rules?: boolean; value?: string | string[]; options?: readonly string[]; list?: string; disabled: boolean; clearable: boolean;
  save(value: string | null, action?: NativeEdit["ruleAction"]): void;
}) {
  const current = typeof value === "string" ? value : "";
  const [draft, setDraft] = useState(current);
  return <div className="native-setting">
    {rules && Array.isArray(value) && value.map((rule, i) => <div className="native-setting-line" key={i}>
      <span className="selectable">{rule}</span><Button disabled={disabled} onClick={() => save(rule, "remove")}>Remove</Button>
    </div>)}
    <div className="native-setting-line">
      {options?.length ? <select aria-label={title} disabled={disabled} value={draft} onChange={e => setDraft(e.target.value)}>
        <option value="" disabled={!clearable}>{value ? "Use inherited value" : "Unset"}</option>
        {current && !options.includes(current) && <option value={current}>{current}</option>}
        {options.map(o => <option key={o} value={o}>{o === "true" ? "On" : o === "false" ? "Off" : o}</option>)}
      </select> : <input aria-label={title} disabled={disabled} list={list} className="shell-field request-input" value={draft}
        placeholder={rules ? "Enter a rule" : "Unset"} onChange={e => setDraft(e.target.value)} />}
      <Button variant="gray" disabled={disabled || draft.trim() === current || !draft.trim() && (!clearable || rules)}
        onClick={() => save(draft.trim() || null, rules ? "add" : undefined)}>{rules ? "Add" : "Save"}</Button>
    </div>
  </div>;
}
