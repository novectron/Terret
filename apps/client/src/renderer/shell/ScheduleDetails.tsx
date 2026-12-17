import type { TerretClient } from "@terret/client-sdk";
import type { Schedule, ScheduledRun } from "@terret/protocol";
import { useState } from "react";
import { errorText } from "../../shared/error-text.ts";
import { useRequest } from "../state/use-request.ts";
import { useWorkspace } from "../state/workspace.ts";
import { Button, DestructiveSheet } from "../ui/primitives.tsx";
import { harnessName } from "./SessionBits.tsx";
import { scheduleInterval, scheduleTime } from "./schedule-time.ts";

const outcomes: Record<ScheduledRun["state"], string> = {
  running: "Running", completed: "Completed", failed: "Failed", interrupted: "Interrupted", missed: "Missed", skipped: "Skipped",
};
const historyPage = 100;

export type ScheduleDetailsProps = {
  schedule: Schedule; client?: TerretClient; pending: boolean;
  change(action: () => Promise<unknown>): Promise<void>; edit(): void; deleted(): void;
};

/** One schedule: its actions, settings and past runs. */
export function ScheduleDetails({ schedule, client, pending, change, edit, deleted }: ScheduleDetailsProps) {
  const sessions = useWorkspace(s => s.sessions);
  const projectId = "projectId" in schedule.target ? schedule.target.projectId : undefined;
  const project = useWorkspace(s => s.projects.find(p => p.id === projectId)?.name);
  const [confirm, setConfirm] = useState(false);
  const [history, setHistory] = useState<ScheduledRun[]>();
  const [older, setOlder] = useState<ScheduledRun[]>([]);
  const [olderExhausted, setOlderExhausted] = useState(false);

  const [loadingOlder, setLoadingOlder] = useState(false);
  const [historyError, setHistoryError] = useState("");
  const [olderError, setOlderError] = useState("");
  const newestDue = history?.at(-1)?.due;
  useRequest([client, schedule.id], () => client?.request("schedules.history", { id: schedule.id }),
    runs => { setHistory(runs); setHistoryError(""); }, setHistoryError, { interval: 2000 });

  if (!client) return null;
  const activeClient = client;

  async function loadOlder() {
    setLoadingOlder(true);
    setOlderError("");
    try {
      const more = await activeClient.request("schedules.history", { id: schedule.id, before: older.at(-1)?.due ?? newestDue });
      setOlder(current => [...current, ...more]);
      setOlderExhausted(more.length < historyPage);
    } catch (err) { setOlderError(errorText(err)); }
    finally { setLoadingOlder(false); }
  }

  return <div className="schedule-details" role="group" aria-label={schedule.title}>
    <div className="details-actions">
      <Button variant="gray" disabled={pending} onClick={edit}>Edit</Button>
      {schedule.nextDue !== null && <Button variant="gray" disabled={pending} onClick={() => void change(() =>
        client.request("schedules.pause", { id: schedule.id, paused: !schedule.paused }))}>{schedule.paused ? "Resume" : "Pause"}</Button>}
      <Button disabled={pending || history?.some(run => run.state === "running")} onClick={() => setConfirm(true)}>Delete…</Button>
    </div>
    {confirm && <DestructiveSheet title={"Delete " + schedule.title + "?"} action="Delete schedule"
      disabled={pending || history?.some(run => run.state === "running")} onClose={() => setConfirm(false)}
      onConfirm={() => change(async () => {
        await client.request("schedules.delete", { id: schedule.id });
        deleted();
      })}>
      <p className="sheet-text">This also deletes the schedule’s run history.</p>
    </DestructiveSheet>}
    <h3>{schedule.title}</h3>
    <p className="schedule-prompt">{schedule.prompt}</p>
    <dl className="details-list">
      <dt>Runs</dt><dd>{scheduleInterval(schedule.intervalMinutes)}</dd>
      {schedule.nextDue !== null && <><dt>Next run</dt><dd>{schedule.paused ? "Paused" : scheduleTime(schedule.nextDue, schedule.timezone)}</dd></>}
      <dt>Time zone</dt><dd>{schedule.timezone}</dd>
      <dt>Sends to</dt><dd>{"sessionId" in schedule.target ? sessions[schedule.target.sessionId]?.title ?? "Deleted chat"
        : `A new ${harnessName(schedule.target.harness)} chat`}</dd>
      {project && <><dt>Project</dt><dd>{project}</dd></>}
    </dl>
    <h3>Run history</h3>
    {(historyError || olderError) && <p className="sheet-error" role="alert">{historyError || olderError}</p>}
    {history && !history.length && <p className="details-note">No runs yet.</p>}
    <ul className="schedule-history">{[...(history ?? []), ...older.filter(run => newestDue === undefined || run.due < newestDue)].map(run => <li key={run.due}>
      <div>{outcomes[run.state]} · {scheduleTime(run.due, schedule.timezone)}</div>
      {run.detail && <small className="details-note">{run.detail}</small>}
      {run.sessionId && sessions[run.sessionId] && <Button onClick={() => useWorkspace.getState().select(run.sessionId!)}>Open chat</Button>}
    </li>)}</ul>
    {!olderExhausted && history?.length === historyPage && <Button disabled={loadingOlder} onClick={() => void loadOlder()}>Older runs</Button>}
  </div>;
}
