import { errorText } from "../../shared/error-text.ts";
import { useShallow } from "zustand/react/shallow";
import { DefaultsEdit, resolveDefaults, selectedModel, type LaunchDefaults, type Project, type SettingsPatch } from "@terret/protocol";
import { Fragment, useEffect, useState } from "react";
import { useConnection } from "../state/connection.ts";
import { useCatalog, useWorkspace } from "../state/workspace.ts";
import { FormRow, SegmentedControl, Button } from "../ui/primitives.tsx";
import { ModelMenu } from "./ComposerPicker.tsx";
import { useDraftEffort } from "./use-draft-effort.ts";
import { effortLabel, effortSource } from "../state/effort.ts";
import { composerAdapter, modelChoices, supportsAdapterOption } from "../state/composer-adapters.ts";
import { permissionModes } from "./provider-model.ts";
import { canUseWorktree } from "../state/draft-settings.ts";
import { draftStore } from "../state/composer-drafts.ts";

type Option = { id: string | boolean | null; label: string; disabledReason?: string };

export function SessionDefaults({ project, saveSettings }: { project?: Pick<Project, "id" | "path">; saveSettings?(patch: SettingsPatch): Promise<boolean> }) {
  const harnesses = useWorkspace(s => s.harnesses);
  const [selected, setHarness] = useState(() => draftStore.getState().launch.harness);
  const provider = harnesses.find(h => h.id === selected) ?? harnesses[0];
  const harness = provider?.id ?? selected;
  const [error, setError] = useState("");
  const { settings, updateSettings, client, connected } = useConnection(useShallow(s => ({ settings: s.settings, updateSettings: s.updateSettings, client: s.client, connected: s.state === "open" })));
  const { projects, loadGit, git, gitErrors } = useWorkspace(useShallow(s => ({ projects: s.projects, loadGit: s.loadGit, git: s.git, gitErrors: s.gitErrors })));
  const cwd = project?.path ?? "";
  const catalogState = useCatalog(harness, cwd);
  const catalog = catalogState?.catalog ?? null;
  const id = project?.id;
  useEffect(() => { if (id && connected) void loadGit(id); }, [id, connected, loadGit]);
  const local = projects.find(p => p.id === id)?.defaults;
  const global = settings?.defaults;
  const values: LaunchDefaults = (project ? local : global)?.[harness] ?? {};
  const effective = resolveDefaults(harness, {}, local, global, catalog, undefined, { supportsOption: supportsAdapterOption });
  const model = selectedModel(catalog, effective.model);
  const inherit = project ? "Use agent default" : "Use CLI default";

  async function saveEdit(edit: DefaultsEdit) {
    try {
      setError("");
      const parsed = DefaultsEdit.parse(edit);
      if (project) await client?.request("project.setDefaults", { projectId: project.id, edit: parsed });
      else await (saveSettings ?? updateSettings)({ defaults: parsed });
    } catch (err) { setError(errorText(err)); }
  }

  function save(key: keyof LaunchDefaults, value: Option["id"] | undefined) {
    return saveEdit(value === undefined ? { harness, set: {}, clear: key } : { harness, set: { [key]: value } });
  }

  function saveAdapterOption(key: string, value: Option["id"] | undefined) {
    return saveEdit(value === undefined ? { harness, set: {}, clearAdapterOption: key }
      : { harness, set: { adapterOptions: { [key]: value } } });
  }

  function selectField(label: string, value: unknown, options: Option[], onSave: (value: Option["id"] | undefined) => void, inheritedLabel = inherit) {
    if (!options.length && value === undefined && inheritedLabel === inherit) return null;
    const index = options.findIndex(o => o.id === value);
    return <FormRow label={label}>
      <select aria-label={label} value={value === undefined ? "" : index} onChange={e =>
        onSave(e.target.value === "" ? undefined : options[Number(e.target.value)]!.id)}>
        <option value="">{inheritedLabel}</option>
        {value !== undefined && index < 0 && <option value={-1} disabled>{String(value)} (unavailable)</option>}
        {options.map((o, i) => <option key={i} value={i} disabled={!!o.disabledReason}>{o.label}{o.disabledReason && " · " + o.disabledReason}</option>)}
      </select>
    </FormRow>;
  }

  function field(key: Exclude<keyof LaunchDefaults, "adapterOptions">, label: string, options: Option[], inheritedLabel = inherit) {
    return selectField(label, values[key], options, v => void save(key, v), inheritedLabel);
  }

  const workspaces: Option[] = [{ id: "local", label: "Local" }];
  if (!id || canUseWorktree(git[id])) workspaces.push({ id: "worktree", label: "New worktree" });
  const presentation = provider?.capabilities.presentation;
  const adapter = composerAdapter(provider);
  const { reading } = useDraftEffort({ harness, cwd: cwd || null, catalog, revision: catalogState?.revision,
    model: effective.model ?? null, enabled: !!adapter.probeDraftModel && !!model, poll: false });
  const info = adapter.effortInfo({ catalog, model, draft: true, team: false, reading,
    settings: { model: effective.model ?? null, effort: null, mode: adapter.defaultPermission, planMode: false } });
  const nativeEffort = effortLabel(model, info?.inherited?.value);
  const source = effortSource(info?.inherited?.source);
  const inheritedEffort = project ? inherit : nativeEffort
    ? `Use CLI default · ${nativeEffort}${source && info?.inherited?.source !== "model" ? " (" + source + ")" : ""}`
    : "CLI default";
  const models = modelChoices(catalog, values.model ?? null, selectedModel(catalog, project ? global?.[harness]?.model : null));
  const modelLabel = values.model && !selectedModel(catalog, values.model) ? values.model + " (unavailable)" : model?.label ?? inherit;
  const efforts = model?.efforts.map(level => ({ id: level.id,
    label: level.id === info?.recommended ? level.label + " · Recommended" : level.label })) ?? [];
  const modelEfforts = !project ? Object.entries(catalog?.configuredModelEfforts ?? {}) : [];
  return <div className="form-group">
    <FormRow label="Agent">{harnesses.length > 2 ? <select aria-label="Defaults for agent" value={harness}
      onChange={event => setHarness(event.target.value)}>
      {harnesses.map(h => <option key={h.id} value={h.id}>{h.displayName}</option>)}
    </select> : <SegmentedControl label="Defaults for agent" value={harness}
      options={harnesses.map(h => ({ value: h.id, label: h.displayName }))}
      onChange={setHarness} />}</FormRow>
    {models.length ? <FormRow label="Model"><ModelMenu harness={harness} label={modelLabel} choices={models}
      onChoose={choice => void save("model", choice.patch.model ?? undefined)} /></FormRow> : field("model", "Model", [])}
    {(!provider?.capabilities.dynamicConfiguration || efforts.length > 0 || values.effort !== undefined) &&
      field("effort", "Effort", efforts, inheritedEffort)}
    {modelEfforts.length > 0 && <ul className="sheet-note" aria-label="Effort in your CLI config">
      {modelEfforts.map(([id, effort]) => <li key={id}>{id} · {effortLabel(
        catalog?.models.find(model => model.resolvedModel === id || model.id === id), effort)}</li>)}
    </ul>}
    {field("mode", "Permissions", permissionModes(catalog, model, false, presentation))}
    {field("workspace", "Workspace", workspaces)}
    {adapter.defaultOptions(model, catalog).map(({ key, label, options }) =>
      <Fragment key={key}>{selectField(label, values.adapterOptions?.[key], options, v => void saveAdapterOption(key, v))}</Fragment>)}
    {catalogState?.loading && !catalog && <p className="sheet-note">Loading agent options&hellip;</p>}
    {catalogState?.error && <p role="alert" className="sheet-error">{catalogState.error} <Button onClick={() => useWorkspace.getState().invalidateCatalogs(harness)}>Retry</Button></p>}
    {id && gitErrors[id] && <p role="alert" className="sheet-error">{gitErrors[id]}</p>}
    {error && <p role="alert" className="sheet-error">{error}</p>}
  </div>;
}
