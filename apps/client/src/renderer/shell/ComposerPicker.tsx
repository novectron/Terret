import { errorText } from "../../shared/error-text.ts";
import { useConnection } from "../state/connection.ts";
import type { HarnessInfo, SessionSettings } from "@terret/protocol";
import { ChartNoAxesColumnIncreasing, Check, ChevronDown, ChevronRight, Star, Zap } from "lucide-react";
import { Fragment, useEffect, useId, useRef, useState, type CSSProperties } from "react";
import { Menu, Popover } from "../ui/Popover.tsx";
import { HarnessLogo } from "../ui/HarnessLogo.tsx";
import { moveControlFocus } from "../ui/control-focus.ts";
import { IconButton, Switch, Button } from "../ui/primitives.tsx";
import type { PickerChoice, PickerOptions } from "../state/composer-adapters.ts";

type Apply = (patch: Partial<SessionSettings>) => void;
const pickerWidth = 360;

export function ComposerPicker({ harness, harnesses, onHarness, label, options, onChange, onModel, onOpenChange }: {
  harness: string; harnesses?: HarnessInfo[]; onHarness?(id: string): void;
  label: string; options: PickerOptions; onChange: Apply; onModel(choice: PickerChoice): void;
  onOpenChange?(open: boolean): void;
}) {
  const { effort, ultracode, speed, summary } = options;
  const cli = harnesses?.find(h => h.id === harness)?.displayName ?? (harnesses && harness);
  if (!options.models.length && !effort && !speed && !ultracode && !summary) {
    if (!onHarness || !harnesses?.length) return null;
    return <Popover align="end" width={280} trigger={({ open, toggle }) =>
      <Button className="composer-picker composer-model" title="Choose agent"
        aria-haspopup="listbox" aria-expanded={open} onClick={toggle}>
        <HarnessLogo harness={harness} /><span className="composer-model-name">{cli}</span><ChevronDown size={12} />
      </Button>}>
      {close => <Menu header="Agent" items={harnesses.map(h => ({ id: h.id, label: h.displayName,
        selected: harness === h.id, icon: <HarnessLogo harness={h.id} /> }))}
        onSelect={id => { onHarness(id); close(); }} />}
    </Popover>;
  }
  const speedLabel = speed && ("toggle" in speed ? speed.toggle.checked && speed.toggle.label
    : speed.fast && speed.choices.find(choice => choice.selected)?.label);
  return <Popover className="model-popover" align="end" width={harnesses ? 560 : 440} onOpenChange={onOpenChange}
    trigger={({ open, toggle }) =>
      <Button className="composer-picker composer-model" title="Model and effort"
        aria-label={[cli, label, options.effortChip, speedLabel].filter(Boolean).join(" · ")} aria-haspopup="dialog" aria-expanded={open} disabled={!harnesses?.length && !options.models.length} onClick={toggle}>
        {cli && <HarnessLogo harness={harness} />}
        <span className="composer-model-name">{label}</span>{options.effortChip && <>
          <span className="composer-effort">{options.effortChip}</span><ChartNoAxesColumnIncreasing className="effort-bars" size={14} />
        </>}{speedLabel && <Zap size={14} aria-hidden="true" />}
        <ChevronDown size={12} />
      </Button>}>
    {close => <div className="composer-picker-body" role="dialog" aria-label="Model and effort">
      {harnesses && <div className="picker-rail" aria-label="CLI">
        <div className="rail-indicator" style={{ "--row": harnesses.findIndex(h => h.id === harness) } as CSSProperties} />
        {harnesses.map(h => <button type="button" key={h.id} title={h.displayName} aria-pressed={h.id === harness}
          disabled={!onHarness && h.id !== harness} onClick={() => onHarness?.(h.id)}>
          <HarnessLogo harness={h.id} /><span>{h.displayName}</span>
        </button>)}
      </div>}
      <div className="picker-main">
        {harnesses && !onHarness && <p className="menu-note">Start a new chat to switch CLI.</p>}
        <ModelList key={harness} harness={harness} choices={options.models} pick={choice => { onModel(choice); close(); }} />
        {effort && <div className="picker-effort"><div className="picker-effort-head"><strong>{effort.heading}</strong>
          <EffortDefault effort={effort} onChange={onChange} /></div>{effort.stops.length > 0 && <EffortSegments effort={effort} onChange={onChange} />}</div>}
        {(ultracode || speed) && <div className="picker-footer">
          {speed && ("toggle" in speed ? <PickerToggle fast option={speed.toggle} onChange={onChange} />
            : <ChoiceMenu label="Speed" title="Speed" choices={speed.choices} onChoose={choice => onChange(choice.patch)} />)}
          {ultracode && <PickerToggle option={ultracode} onChange={onChange} />}
        </div>}
        {summary && <div className="picker-summary"><ChoiceMenu label="Reasoning summary" title="Reasoning summary" choices={summary}
          value={summary.find(choice => choice.selected)?.label} onChoose={choice => onChange(choice.patch)} /></div>}
      </div>
    </div>}
  </Popover>;
}

/** The level that follows the CLI is named here, so each segment stays one line. */
function EffortDefault({ effort, onChange }: { effort: NonNullable<PickerOptions["effort"]>; onChange: Apply }) {
  const level = effort.stops.find(stop => stop.inherited);
  if (!level && !effort.reset) return null;
  return <span className="picker-effort-default">Default: {level?.label ?? effort.defaultLabel ?? "CLI setting"}{effort.environment && " · from environment"}
    {effort.reset && <Button onClick={() => onChange({ effort: null })}>Reset effort</Button>}</span>;
}

function EffortSegments({ effort, onChange }: { effort: NonNullable<PickerOptions["effort"]>; onChange: Apply }) {
  const { current, stops } = effort;
  const tabStop = stops[current] && !stops[current].disabled ? current : stops.findIndex(stop => !stop.disabled);
  return <div className="effort-segments" role="radiogroup" aria-label="Effort"
    onKeyDown={e => moveControlFocus(e, '[role="radio"]', "both", true)}
    style={{ "--count": stops.length, "--index": current } as CSSProperties}>
    {current >= 0 && <span className="effort-thumb" />}
    {stops.map((stop, i) => <button key={stop.id} type="button" className="effort-stop" role="radio"
      aria-checked={i === current} disabled={stop.disabled} tabIndex={i === tabStop ? 0 : -1}
      title={[stop.label, stop.badge, stop.inherited && "Default", stop.title].filter(Boolean).join(" · ")}
      onClick={() => onChange(stop.patch)}>
      <span className="effort-label">{stop.label}</span>{stop.badge && <Star size={10} aria-label="Recommended" />}
    </button>)}
  </div>;
}

function ChoiceMenu({ label, title, choices, value, onChoose }: {
  label: string; title: string; choices: PickerChoice[]; value?: string; onChoose(choice: PickerChoice): void;
}) {
  return <Popover width={pickerWidth} trigger={({ open, toggle }) =>
    <PickerOption label={label} title={title} value={value} open={open} toggle={toggle} />}>
    {close => <div onKeyDown={e => { if (e.key === "ArrowLeft") { e.preventDefault(); close(); } }}>
      <Menu header={title} items={choices} onSelect={id => {
        const choice = choices.find(item => item.id === id);
        close();
        if (choice) onChoose(choice);
      }} />
    </div>}
  </Popover>;
}

export function ModelMenu({ harness, label, choices, onChoose }: {
  harness: string; label: string; choices: PickerChoice[]; onChoose(choice: PickerChoice): void;
}) {
  return <Popover className="model-popover" width={pickerWidth} trigger={({ open, toggle }) =>
    <PickerOption label={label} title="Model" open={open} toggle={toggle} />}>
    {close => <ModelList harness={harness} choices={choices} pick={choice => { close(); onChoose(choice); }} />}
  </Popover>;
}

function PickerOption({ label, title, value, open, toggle }: {
  label: string; title: string; value?: string; open: boolean; toggle(): void;
}) {
  return <button type="button" className="picker-option" aria-label={title} aria-haspopup="listbox" aria-expanded={open} onClick={toggle}
    onKeyDown={e => { if (!open && e.key === "ArrowRight") { e.preventDefault(); toggle(); } }}>
    <span>{label}</span>{value && <span className="picker-option-value">{value}</span>}<ChevronRight size={14} />
  </button>;
}

function modelRows(choices: PickerChoice[]) {
  const groups = new Map<string | undefined, PickerChoice[]>();
  for (const choice of choices) {
    const group = groups.get(choice.provider);
    if (group) group.push(choice);
    else groups.set(choice.provider, [choice]);
  }
  // Headings occupy a grid row but aren't keyboard stops or favorites.
  let gridRow = 0;
  return [...groups].flatMap(([provider, group]) => group.map((choice, index) => {
    const heading = index === 0 && (provider ?? (groups.size > 1 ? "Other" : undefined));
    if (heading) gridRow++;
    return { choice, heading, gridRow: ++gridRow };
  }));
}

function ModelList({ harness, choices, pick }: { harness: string; choices: PickerChoice[]; pick(choice: PickerChoice): void }) {
  const favorites = useConnection(s => s.settings?.modelFavorites[harness]);
  const save = useConnection(s => s.updateSettings);
  const [olderOpen, setOlderOpen] = useState(() => choices.some(row => row.selected && row.older && !favorites?.includes(row.modelId ?? row.id)));
  const [filter, setFilter] = useState("");
  const [cursor, setCursor] = useState<number>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const base = useId();
  const search = useRef<HTMLInputElement>(null);
  useEffect(() => { search.current?.focus(); }, []);
  const favorite = (row: PickerChoice) => favorites?.includes(row.modelId ?? row.id) ?? false;
  const query = filter.trim().toLowerCase();
  const matches = choices.filter(row => [row.label, row.provider, row.modelId ?? row.id].join(" ").toLowerCase().includes(query))
    .sort((a, b) => Number(favorite(b)) - Number(favorite(a)));
  const older = matches.filter(row => row.older && !favorite(row));
  const primary = matches.filter(row => !row.older || favorite(row));
  const expanded = olderOpen || !!query;
  const rows = modelRows(expanded ? [...primary, ...older] : primary);
  const active = Math.min(cursor ?? Math.max(0, rows.findIndex(row => row.choice.selected)), rows.length - 1);
  useEffect(() => { document.getElementById(base + active)?.scrollIntoView({ block: "nearest" }); }, [base, active]);
  async function toggle(row: PickerChoice) {
    const id = row.modelId ?? row.id;
    setSaving(true); setError("");
    try { await save({ modelFavorite: { harness, model: id, favorite: !favorite(row) } }); }
    catch (err) { setError(errorText(err)); }
    finally { setSaving(false); }
  }
  const disclosure = older.length > 0 && <button type="button" className="picker-older" aria-expanded={expanded}
    disabled={!!query} onClick={() => setOlderOpen(!olderOpen)}><ChevronRight size={12} className={expanded ? "chevron is-open" : "chevron"} /> Older models</button>;
  return <div className="model-list"><input ref={search} type="search" role="combobox" aria-label="Search models" placeholder="Search models"
    aria-autocomplete="list" aria-expanded="true" aria-controls={base} aria-activedescendant={active >= 0 ? base + active : undefined}
    value={filter} onChange={e => { setFilter(e.target.value); setCursor(0); }} onKeyDown={e => {
      if (e.key === "ArrowDown") setCursor(Math.max(0, Math.min(rows.length - 1, active + 1)));
      else if (e.key === "ArrowUp") setCursor(Math.max(0, active - 1));
      else if (e.key === "Enter" && rows[active]) pick(rows[active].choice);
      else return;
      e.preventDefault();
    }} />
    {disclosure}
    <div className="menu model-choice-grid">
      <div className="model-options" role="listbox" id={base} aria-label="Models" style={{ gridRow: `1 / span ${rows.at(-1)?.gridRow ?? 1}` }}>
        {rows.map(({ choice: row, heading }, index) => <Fragment key={row.id}>
          {heading && <div className="menu-header" aria-hidden="true">{heading}</div>}
          <button type="button" className={"menu-item" + (active === index ? " is-active" : "")}
            role="option" tabIndex={-1} id={base + index} aria-selected={!!row.selected} aria-description={row.provider}
            title={row.title} onClick={() => pick(row)} onMouseMove={() => active !== index && setCursor(index)}>
            <span className="menu-check">{row.selected && <Check size={14} />}</span><span className="menu-label">{row.label}</span>
            {row.badge && <span className="menu-badge">{row.badge}</span>}
            {row.creditGated && <span className="menu-badge">Requires usage credits</span>}
          </button>
        </Fragment>)}
      </div>
      {rows.map(({ choice: row, gridRow }) => <div key={row.id} className="model-favorite-cell" style={{ gridRow }}>
        <IconButton small icon={Star} size={14} className="model-favorite" label={["Favorite", row.label, row.provider].join(" ").trim()} active={favorite(row)}
          disabled={saving} onClick={() => void toggle(row)} />
      </div>)}
    </div>{!matches.length && <p className="menu-note">No matching models</p>}{error && <p role="alert">{error}</p>}</div>;
}

function PickerToggle({ option, onChange, fast }: { fast?: boolean; option: NonNullable<PickerOptions["ultracode"]>; onChange: Apply }) {
  return <label className="picker-toggle" title={option.title}>
    {fast && <Zap size={14} />} {option.label}
    <Switch checked={option.checked}
      onChange={e => onChange(option.change(e.target.checked))} />
  </label>;
}
