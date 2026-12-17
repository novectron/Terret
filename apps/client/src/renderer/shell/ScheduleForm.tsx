import { CHATS_PROJECT_ID, ScheduleSpec, type Schedule } from "@terret/protocol";
import { useState, type FormEvent } from "react";
import { useShallow } from "zustand/react/shallow";
import { errorText } from "../../shared/error-text.ts";
import { useWorkspace } from "../state/workspace.ts";
import { useDisplayPath } from "../ui/path-display.ts";
import { Button, SheetActions } from "../ui/primitives.tsx";
import { harnessName } from "./SessionBits.tsx";
import { scheduleDateInput, scheduleInstant } from "./schedule-time.ts";

const browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone;

/** Creates a schedule, or edits the one in value. */
export function ScheduleForm({ value, disabled, save }: {
  value?: Schedule; disabled: boolean; save(spec: ScheduleSpec): Promise<void>;
}) {
  const [error, setError] = useState("");
  const shownPath = useDisplayPath();
  const { sessions, projects, harnesses, probes } = useWorkspace(useShallow(s => ({ sessions: s.sessions, projects: s.projects, harnesses: s.harnesses, probes: s.probes })));
  const installed = harnesses.filter(harness => probes[harness.id]?.installed);
  const [target, setTarget] = useState(value ? "sessionId" in value.target ? value.target.sessionId : "new" : "new");
  const [projectId, setProject] = useState(value && "projectId" in value.target ? value.target.projectId : "");
  const [harness, setHarness] = useState(value && "harness" in value.target ? value.target.harness : installed[0]?.id ?? "");
  const [timezone, setTimezone] = useState(value?.timezone ?? browserZone);
  const [date, setDate] = useState(() => scheduleDateInput(value?.at ?? Date.now() + 300_000, value?.timezone ?? browserZone));
  const [interval, setInterval] = useState(value?.intervalMinutes?.toString() ?? "");
  const chats = Object.values(sessions).filter(session => !session.archived && !session.nativeGone && !session.teamMember);
  const folders = projects.filter(project => project.id !== CHATS_PROJECT_ID && !project.discovered);
  const zones = Intl.supportedValuesOf("timeZone");
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError("");
    const data = new FormData(event.currentTarget);
    try {
      const spec = ScheduleSpec.parse({
        title: data.get("title"), prompt: data.get("prompt"), timezone,
        at: value && timezone === value.timezone && date === scheduleDateInput(value.at, timezone) ? value.at : scheduleInstant(date, timezone),
        intervalMinutes: interval ? Number(interval) : null,
        target: target === "new" ? { projectId, harness } : { sessionId: target },
      });
      await save(spec);
    } catch (err) { setError(errorText(err)); }
  }
  return <form className="schedule-fields" onSubmit={event => void submit(event)}>
    <label>Name<input className="shell-field request-input" name="title" required maxLength={200} defaultValue={value?.title} /></label>
    <label>Prompt<textarea className="shell-field request-input" name="prompt" rows={4} required defaultValue={value?.prompt} /></label>
    <label>Send to<select value={target} onChange={e => setTarget(e.target.value)}>
      <option value="new">A new chat</option>
      {chats.map(chat => <option key={chat.id} value={chat.id}>{chat.title} · {harnessName(chat.harness)}</option>)}
    </select></label>
    {target === "new" && <>
      <label>Folder<select required value={projectId} onChange={event => setProject(event.target.value)}>
        <option value="">Choose an added folder</option>
        {folders.map(project => <option key={project.id} value={project.id}>{shownPath(project.path) ?? project.name}</option>)}
      </select></label>
      <label>CLI<select required value={harness} onChange={event => setHarness(event.target.value)}>
        <option value="">Choose a CLI</option>
        {installed.map(item => <option key={item.id} value={item.id}>{item.displayName}</option>)}
      </select></label>
    </>}
    <label>Time zone<select value={timezone} onChange={e => setTimezone(e.target.value)}>
      {[...new Set(["UTC", browserZone, timezone, ...zones])].map(zone => <option key={zone}>{zone}</option>)}
    </select></label>
    <label>Start time<input className="shell-field request-input" type="datetime-local" required value={date} onChange={e => setDate(e.target.value)} /></label>
    <label>Repeat every (minutes)<input className="shell-field request-input" type="number" min={1} step={1} max={525_600}
      placeholder="Leave blank to run once" value={interval} onChange={e => setInterval(e.target.value)} /></label>
    {error && <p className="sheet-error" role="alert">{error}</p>}
    <SheetActions><Button type="submit" variant="filled" disabled={disabled}>Save schedule</Button></SheetActions>
  </form>;
}
