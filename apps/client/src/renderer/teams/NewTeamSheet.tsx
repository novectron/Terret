import { useAction } from "../ui/use-action.ts";
import { draftStore } from "../state/composer-drafts.ts";
import { isReservedName, sanitizeName } from "@terret/acf-agent";
import { defaultTeamPermission, preferredMode, selectedModel, toTeamPermission, TeamPermission, type Project, type SessionSummary, type TeamAgent, type TeamSuggestionItem } from "@terret/protocol";
import { Plus, ShieldAlert, TriangleAlert, X } from "lucide-react";
import { useCallback, useLayoutEffect, useState } from "react";
import { AutoResumeSwitch, harnessName } from "../shell/SessionBits.tsx";
import { ComposerPicker } from "../shell/ComposerPicker.tsx";
import { composerAdapter, pickerOptions } from "../state/composer-adapters.ts";
import { teamPermissionModes } from "../shell/provider-model.ts";
import { useDraftEffort } from "../shell/use-draft-effort.ts";
import { draftModelBlock } from "../state/model-readiness.ts";
import { MemberInitial } from "./TeamBits.tsx";
import { useConnection } from "../state/connection.ts";
import { trustFolder } from "../state/folder-trust.ts";
import { useHarnessInfo, useCatalog, useWorkspace } from "../state/workspace.ts";
import { ModePicker } from "../shell/ModePicker.tsx";
import { Button, IconButton, Sheet, SheetActions } from "../ui/primitives.tsx";
import { WorkspaceChoice } from "./WorkspaceChoice.tsx";
import type { Workspace } from "./workspace-view.ts";

// Until the person picks a mode, an agent follows Terret's default for its CLI and model.
type Chip = TeamAgent & { key: string; modeChosen?: boolean };

// Distinct first names distinguish agents in threads and avatars.
const NAMES = ["Mira", "Theo", "Nora", "Iris", "Leo", "Ada", "Felix", "Juno", "Omar", "Vera"];
function newChip(harness: string, names: string[]): Chip {
  const taken = (v: string) => names.some(n => n.toLowerCase() === v.toLowerCase());
  let name = NAMES.find(n => !taken(n)) ?? harnessName(harness);
  for (let n = 2; taken(name); n++) name = harnessName(harness) + " " + n;
  return { key: crypto.randomUUID(), harness, displayName: name, model: null, effort: null, mode: defaultTeamPermission, autoResume: true };
}

export function NewTeamSheet({ project, source, suggestion, onClose }: {
  project: Project; source?: SessionSummary; suggestion?: TeamSuggestionItem; onClose(): void;
}) {
  const { client, settings } = useConnection();
  const { harnesses, probes, selectTeam } = useWorkspace();
  const draft = draftStore(s => s.launch);
  const userName = settings?.profile.name ?? "";
  const [chips, setChips] = useState<Chip[]>(() => {
    if (source) {
      const initial: Chip[] = [{ ...newChip(source.harness, [userName]), model: source.settings.model, effort: source.settings.effort,
        mode: toTeamPermission(source.settings.mode, harnesses.find(h => h.id === source.harness)?.capabilities.presentation?.teamPermissions) ?? defaultTeamPermission, key: source.id, autoResume: source.autoResume }];
      for (const agent of suggestion?.agents ?? []) {
        initial.push({ ...newChip(agent.harness, [userName, ...initial.map(c => c.displayName)]), model: agent.model ?? null });
      }
      return initial;
    }
    const first = harnesses.find(h => h.id === draft.harness && probes[h.id]?.team?.capable)
      ?? harnesses.find(h => probes[h.id]?.team?.capable);
    return first ? [newChip(first.id, [userName])] : [];
  });
  const [blocked, setBlocked] = useState<ReadonlySet<string>>(new Set());
  const reportBlock = useCallback((key: string, unavailable: boolean) => setBlocked(previous => {
    if (previous.has(key) === unavailable) return previous;
    const next = new Set(previous);
    if (unavailable) next.add(key);
    else next.delete(key);
    return next;
  }), []);
  const [goal, setGoal] = useState(suggestion?.goal ?? "");
  const [defaultWorkspace, setDefaultWorkspace] = useState<Workspace>("shared");
  const { pending: busy, error, act: perform } = useAction();
  const names = chips.map(c => sanitizeName(c.displayName).toLowerCase());
  const invalidNames = new Set(names).size !== names.length || names.some(n => n && isReservedName(n, userName));
  const customSource = source?.settings.mode === "custom";
  const ready = !customSource && !!client && chips.length >= (source ? 2 : 1) && chips.every(c => probes[c.harness]?.team?.capable && !blocked.has(c.key))
    && names.every(Boolean) && !invalidNames && ((source && !suggestion) || goal.trim());

  const create = async () => {
    if (!client || busy || !ready) return;
    await perform(async () => {
      if (project.discovered && !await trustFolder(client, project.path)) {
        return;
      }
      const agents = chips.filter(c => c.key !== source?.id).map(({ key, modeChosen, ...agent }) => agent);
      const team = source
        ? await client.request("team.fromSession", { sessionId: source.id, displayName: chips[0]!.displayName, agents,
          autoResume: chips[0]!.autoResume, defaultWorkspace, ...(suggestion && { suggestion: { id: suggestion.id, goal: goal.trim() } }) })
        : await client.request("team.create", { projectId: project.id, goal: goal.trim(), agents, defaultWorkspace });
      selectTeam(team.id);
      onClose();
    });
  };

  return (
    <Sheet title="New team" confirm busy={busy} onClose={onClose}>
      <form className="team-form" onSubmit={e => { e.preventDefault(); void create(); }}>
        <fieldset disabled={busy}>
          <label className="team-form-label" htmlFor="team-goal">Goal</label>
          {source && !suggestion ? <p className="sheet-text team-draft-note">{chips[0]?.displayName || "Your agent"} will draft a Goal from this chat. You can edit and approve it in the Action Center.</p>
            : <textarea id="team-goal" className="request-input team-goal-input" rows={3} placeholder="What should this team accomplish?"
                maxLength={suggestion ? 16_000 : undefined}
                value={goal} onChange={e => setGoal(e.target.value)} />}
          <WorkspaceChoice projectId={project.id} value={defaultWorkspace} change={setDefaultWorkspace} />
          <div className="team-form-label">Agents</div>
          <div className="team-chips">
            {chips.map(chip => <AgentChip key={chip.key} chip={chip} cwd={project.path} reportBlock={reportBlock} source={chip.key === source?.id ? source : undefined}
              change={patch => setChips(list => list.map(c => c.key === chip.key ? { ...c, ...patch } : c))}
              remove={() => setChips(list => list.filter(c => c.key !== chip.key))} />)}
          </div>
          <div className="team-add-choices" aria-label="Add an agent">
            {harnesses.map(h => {
              const probe = probes[h.id];
              const capable = probe?.team?.capable;
              if (h.capabilities.dynamicConfiguration && !capable) return null;
              const label = capable ? harnessName(h.id) : probe ? "Update " + harnessName(h.id) : "Checking " + harnessName(h.id) + "…";
              return <Button key={h.id} variant="gray" disabled={!capable} title={probe?.team?.reason ?? "Add " + harnessName(h.id)}
                aria-label={capable ? "Add " + harnessName(h.id) : label}
                onClick={() => setChips(list => [...list, newChip(h.id, [...list.map(c => c.displayName), userName])])}>
                {capable ? <Plus size={14} /> : <TriangleAlert size={14} />} {label}
              </Button>;
            })}
          </div>
          {invalidNames && <p className="team-warning">Choose different names for you and each agent.</p>}
        </fieldset>
        {error && <p className="sheet-error" role="alert">{error}</p>}
        <SheetActions><Button variant="filled" type="submit" disabled={!ready || busy}>{busy ? "Creating…" : "Create team"}</Button></SheetActions>
      </form>
    </Sheet>
  );
}

function AgentChip({ chip, cwd, source, change, remove, reportBlock }: {
  chip: Chip; cwd: string; reportBlock(key: string, unavailable: boolean): void; source?: SessionSummary; change(patch: Partial<Chip>): void; remove(): void;
}) {
  const probe = useWorkspace(s => s.probes[chip.harness]);
  const catalogState = useCatalog(chip.harness, cwd, !source && !!probe?.team?.capable);
  const catalog = catalogState?.catalog ?? null;
  const settings = source?.settings ?? { suspendedControls: chip.suspendedControls, model: chip.model, effort: chip.effort, mode: chip.mode, planMode: false };
  const model = selectedModel(catalog, settings.model);
  const info = useHarnessInfo(chip.harness);
  const adapter = composerAdapter(info);
  const [pickerOpen, setPickerOpen] = useState(false);
  const { reading } = useDraftEffort({
    harness: chip.harness, cwd, model: chip.model, catalog,
    enabled: !source && !!adapter.probeDraftModel && !!catalog, poll: pickerOpen,
  });
  const modelBlock = draftModelBlock(reading);
  const preferred = toTeamPermission(preferredMode(catalog, chip.model) ?? defaultTeamPermission,
    info?.capabilities.presentation?.teamPermissions) ?? defaultTeamPermission;
  useLayoutEffect(() => {
    if (!source && !chip.modeChosen && catalog && chip.mode !== preferred) change({ mode: preferred });
  }, [source, chip.modeChosen, catalog, chip.mode, preferred, change]);
  useLayoutEffect(() => {
    reportBlock(chip.key, !!modelBlock);
    return () => reportBlock(chip.key, false);
  }, [chip.key, modelBlock, reportBlock]);
  const picker = pickerOptions(adapter, { catalog, model, settings, team: true, draft: true, reading });
  const modelLabel = model?.label
    ?? settings.model ?? (catalogState?.loading ? "Loading…" : "Default");
  return <div className="team-chip">
    <div className="team-chip-head"><MemberInitial name={chip.displayName || harnessName(chip.harness)} />
      <div className="team-chip-identity"><span>{harnessName(chip.harness)}{source && " · Current chat"}</span>
        <input className="request-input" aria-label="Agent name" title="Name used in threads and @mentions" value={chip.displayName} placeholder="Display name" maxLength={64}
          onChange={e => change({ displayName: e.target.value })} />
      </div>
      {!source && <IconButton icon={X} size={14} label={"Remove " + (chip.displayName || "agent")} onClick={remove} />}
    </div>
    {source ? <p className="team-meta">{source.title} · {settings.model ?? "Default model"} · {settings.effort ?? "Default effort"} · {settings.mode}</p> :
      <div className="team-agent-fields">
        <div className="team-field"><span>Model and effort</span>
          <ComposerPicker harness={chip.harness} label={modelLabel} options={picker} onOpenChange={setPickerOpen}
            onChange={({ effort }) => change({ effort, suspendedControls: undefined })}
            onModel={({ selected, patch: { model, effort, suspendedControls } }) => {
              if (!selected || model !== chip.model) change({ model, effort: effort === undefined ? chip.effort : effort, suspendedControls });
            }} /></div>
        <div className="team-field"><span>Permissions</span><ModePicker icons={info?.capabilities.presentation?.permissionIcons} mode={chip.mode} modes={catalog ? teamPermissionModes(catalog, info?.capabilities.presentation) : []}
          onChange={mode => change({ mode: TeamPermission.parse(mode), modeChosen: true })} /></div>
      </div>}
    {modelBlock && <p className="team-warning" role="alert">{modelBlock}</p>}
    <AutoResumeSwitch checked={chip.autoResume} change={autoResume => change({ autoResume })} />
    {settings.mode === "custom" && <p className="team-warning">Choose a team permission mode in the source chat first.</p>}
    {settings.mode !== "custom" && chip.mode === defaultTeamPermission && <p className="team-warning"><ShieldAlert size={14} /> Team messages will need your approval</p>}
    {probe && !probe.team?.capable && <p className="team-warning"><TriangleAlert size={14} /> {probe.team?.reason ?? `Update ${harnessName(chip.harness)}`}</p>}
  </div>;
}
