import { draftStore } from "../state/composer-drafts.ts";
import { useRequest } from "../state/use-request.ts";
import { errorText } from "../../shared/error-text.ts";
import type { ActiveWork } from "@terret/protocol";
import { useState } from "react";
import { useConnection } from "../state/connection.ts";
import { trustFolder } from "../state/folder-trust.ts";
import { terminalScope } from "../state/terminal-layout.ts";
import { useUi } from "../state/ui.ts";
import { useWorkspace } from "../state/workspace.ts";
import { Button, Sheet } from "../ui/primitives.tsx";
import { WorkingIndicator } from "../ui/WorkingIndicator.tsx";
import { harnessName } from "./SessionBits.tsx";
import { displayPath, useHomeDir } from "../ui/path-display.ts";
import "./work-sheet.css";

const statusLabels: Record<string, string> = { active: "Working", working: "Working", idle: "Idle",
  busy: "Working", waiting: "Waiting", blocked: "Blocked", done: "Done", failed: "Failed", stopped: "Stopped",
  starting: "Starting", "awaiting-input": "Waiting for input" };

type WorkSelection = Pick<ActiveWork, "id" | "selection">;

export function WorkSheet({ close }: { close(): void }) {
  const home = useHomeDir();
  const harnesses = useWorkspace(s => s.harnesses);
  const client = useConnection(s => s.state === "open" ? s.client : undefined);
  const [rows, setRows] = useState<ActiveWork[]>();
  const [selected, setSelected] = useState<WorkSelection>();
  const [logs, setLogs] = useState<WorkSelection & { text: string }>();
  const [showLogs, setShowLogs] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const row = rows?.find(row => row.id === selected?.id && row.selection === selected.selection);

  useRequest([client], () => client ? client.request("activeWork.list", {}) : undefined,
    setRows, setError, { interval: 2000 });

  useRequest([client, selected, showLogs], () => client && selected && showLogs ? client.request("activeWork.logs", selected) : undefined,
    ({ text }) => { if (selected) setLogs({ ...selected, text }); }, setError, { interval: 2000, stopOnError: true });

  async function act(action: "attach" | "stop", row: ActiveWork) {
    if (!client || pending) return;
    setPending(true);
    setError("");
    try {
      const ref = { id: row.id, selection: row.selection };
      if (action === "stop") {
        await client.request("activeWork.stop", ref);
        setRows(await client.request("activeWork.list", {}));
        return;
      }
      if (row.needsTrust && row.cwd && !await trustFolder(client, row.cwd)) return;
      const result = await client.request("activeWork.attach", ref);
      if ("sessionId" in result) {
        useWorkspace.getState().select(result.sessionId);
        if (result.childId) useUi.getState().showChild(result.sessionId, result.childId);
      } else {
        const { selectedSessionId, selectedTeamId } = useWorkspace.getState();
        if (selectedTeamId) useWorkspace.getState().select(null);
        const scope = terminalScope(selectedSessionId, draftStore.getState().launch.projectId);
        useUi.getState().openTerminal(scope, { ...result, attachOnly: true });
      }
      close();
    } catch (err) { setError(errorText(err)); }
    finally { setPending(false); }
  }

  return <Sheet title="Active work" onClose={close}><div className="work-content">
    {error && <p role="alert" className="sheet-error">{error}</p>}
    {!client ? <p className="details-note">Waiting for the server.</p>
      : !rows ? <p role="status" className="details-note">Loading active work…</p>
      : !rows.length && <p className="details-note">No active work.</p>}
    {!!rows?.length && <div className="work-layout">
      <ul className="work-list" aria-label="Active work">
        {rows.map(row => <li key={row.id}><Button className="work-row" aria-pressed={row.id === selected?.id && row.selection === selected.selection}
          onClick={() => { setSelected({ id: row.id, selection: row.selection }); setShowLogs(false); setLogs(undefined); setError(""); }}>
          <span>{row.title}</span>
          <small>{row.working && <WorkingIndicator harness={row.harness} />} {[row.harness && harnessName(row.harness),
            harnesses.find(h => h.id === row.harness)?.capabilities.presentation?.activeWorkStatuses?.[row.status] ?? statusLabels[row.status] ?? row.status].filter(Boolean).join(" · ")}</small>
        </Button></li>)}
      </ul>
      {row && <section className="work-inspector" aria-label={row.title}>
        <h3>{row.title}</h3>
        <div className="details-actions">
          {row.attach && <Button variant="gray" disabled={pending} onClick={() => void act("attach", row)}>
            {row.needsTrust ? "Trust and attach…" : row.kind === "subagent" ? "Open transcript" : row.sessionId && row.kind === "session" ? "Open" : "Attach"}
          </Button>}
          {row.logs && <Button aria-pressed={showLogs} onClick={() => setShowLogs(!showLogs)}>Logs</Button>}
          {row.stop && <Button variant="filled" disabled={pending} onClick={() => void act("stop", row)}>Stop</Button>}
        </div>
        {row.cwd && home !== undefined && <p className="details-note">{displayPath(row.cwd, home)}</p>}
        {row.detail && <p className="details-note">{row.detail}</p>}
        {showLogs && <pre className="work-output" tabIndex={0}>{logs?.id === row.id && logs.selection === row.selection ? logs.text || "No output yet." : "Loading output…"}</pre>}
      </section>}
    </div>}
  </div></Sheet>;
}
