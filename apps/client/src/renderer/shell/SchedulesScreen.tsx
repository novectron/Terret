import type { ResultOf, Schedule } from "@terret/protocol";
import { CalendarClock } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { errorText } from "../../shared/error-text.ts";
import { useConnection } from "../state/connection.ts";
import { queuedRefresh } from "../state/queued-refresh.ts";
import { useWorkspace } from "../state/workspace.ts";
import { Button, Sheet } from "../ui/primitives.tsx";
import { PanelPane, type Panel } from "./PanelPane.tsx";
import { ScheduleDetails, type ScheduleDetailsProps } from "./ScheduleDetails.tsx";
import { ScheduleForm } from "./ScheduleForm.tsx";
import { Screen, ScreenRow, ScreenSection } from "./Screen.tsx";
import { harnessName } from "./SessionBits.tsx";
import { scheduleInterval, scheduleTime } from "./schedule-time.ts";
import "./schedules.css";

const PANELS: readonly Panel<ScheduleDetailsProps>[] = [
  { id: "schedule", title: "Schedule", icon: CalendarClock, Body: ({ subject }) => <ScheduleDetails key={subject.schedule.id} {...subject} /> },
];

/** Prompts Terret sends at a chosen time, and the ones a CLI session scheduled for itself. */
export function SchedulesScreen() {
  const client = useConnection(s => s.state === "open" ? s.client : undefined);
  const sessions = useWorkspace(s => s.sessions);
  const [data, setData] = useState<ResultOf<"schedules.list">>();
  const [selected, setSelected] = useState<string>();
  const [edit, setEdit] = useState<{ id: string; value?: Schedule }>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const schedule = data?.schedules.find(schedule => schedule.id === selected);
  const native = new Map<string, ResultOf<"schedules.list">["native"]>();
  for (const run of data?.native ?? []) {
    const harness = sessions[run.sessionId]?.harness ?? "";
    const runs = native.get(harness);
    if (runs) runs.push(run);
    else native.set(harness, [run]);
  }

  const [listError, setListError] = useState("");
  const refresh = useRef<() => Promise<void>>(async () => {});
  useEffect(() => {
    if (!client) return;
    const reader = queuedRefresh(async () => {
      const result = await client.request("schedules.list", {});
      if (reader.active) { setData(result); setListError(""); }
    }, setListError);
    refresh.current = reader.refresh;
    void reader.refresh();
    const timer = setInterval(reader.refresh, 2000);
    return () => { clearInterval(timer); reader.dispose(); };
  }, [client]);

  async function change(action: () => Promise<unknown>) {
    setPending(true);
    setError("");
    try {
      await action();
      await refresh.current();
    } catch (err) { setError(errorText(err)); }
    finally { setPending(false); }
  }

  const groups = [
    { title: "Active", rows: data?.schedules.filter(s => s.nextDue !== null && !s.paused) },
    { title: "Paused", rows: data?.schedules.filter(s => s.nextDue !== null && s.paused) },
    { title: "Finished", rows: data?.schedules.filter(s => s.nextDue === null) },
  ];

  return <>
    <Screen title="Schedules" actions={<Button variant="gray" disabled={!client} onClick={() => setEdit({ id: crypto.randomUUID() })}>New schedule</Button>}>
      <p className="details-note">Schedules run while Terret is running, including in the tray.</p>
      {(error || listError) && <p className="sheet-error" role="alert">{error || listError}</p>}
      {!data && !listError && <p className="details-note">Loading…</p>}
      {data?.schedules.length === 0 && <p className="details-note">No schedules yet.</p>}
      {groups.map(({ title, rows }) => !!rows?.length && <ScreenSection key={title} title={title}><ul className="screen-list">
        {rows.map(row => <ScreenRow key={row.id} title={row.title} selected={row.id === selected}
          harness={"harness" in row.target ? row.target.harness : sessions[row.target.sessionId]?.harness}
          detail={scheduleInterval(row.intervalMinutes)} accessory={row.nextDue !== null && !row.paused && scheduleTime(row.nextDue, row.timezone)}
          onSelect={() => { setSelected(row.id); setError(""); }} />)}
      </ul></ScreenSection>)}
      {[...native].map(([harness, runs]) => <ScreenSection key={harness} title={harness ? harnessName(harness) + " session schedules" : "Session schedules"}>
        <ul className="screen-list">{runs.map(run => <ScreenRow key={run.sessionId + "/" + run.id} harness={harness}
          title={sessions[run.sessionId]?.title ?? run.sessionId} detailTitle={run.prompt}
          detail={`${run.recurring ? "Recurring" : "One time"} · ${run.schedule} · ${run.prompt}`}
          actions={sessions[run.sessionId] && <Button onClick={() => useWorkspace.getState().select(run.sessionId)}>Open chat</Button>} />)}</ul>
      </ScreenSection>)}
    </Screen>
    {schedule && <PanelPane panels={PANELS} selected="schedule" onSelect={() => {}} onClose={() => setSelected(undefined)}
      subject={{ schedule, client, pending, change, edit: () => setEdit({ id: schedule.id, value: schedule }),
        deleted: () => setSelected(current => current === schedule.id ? undefined : current) }} />}
    {edit && <Sheet title={edit.value ? "Edit schedule" : "New schedule"} confirm busy={pending} onClose={() => setEdit(undefined)}>
      <ScheduleForm key={edit.id} value={edit.value} disabled={pending || !client} save={async spec => {
        setPending(true);
        try {
          const saved = await client!.request("schedules.save", { id: edit.id, create: !edit.value, spec });
          setSelected(saved.id);
          setEdit(undefined);
        } finally { setPending(false); }
        await refresh.current();
      }} />
    </Sheet>}
  </>;
}
