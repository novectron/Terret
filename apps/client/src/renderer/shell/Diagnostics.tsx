import { useRequest } from "../state/use-request.ts";
import { Fragment, useState } from "react";
import type { DiagnosticPaths } from "../../shared/bridge.ts";
import { useWorkspace } from "../state/workspace.ts";
import { Button } from "../ui/primitives.tsx";
import { diagnosticRows, diagnosticsText } from "./diagnostics.ts";

export function Diagnostics({ offline = false }: { offline?: boolean }) {
  const harnesses = useWorkspace(s => s.harnesses);
  const probes = useWorkspace(state => offline ? undefined : state.probes);
  const [paths, setPaths] = useState<DiagnosticPaths>();
  const [status, setStatus] = useState("");
  useRequest([], () => window.terret.getDiagnosticPaths(),
    setPaths, () => setStatus("Couldn’t read the data folder."));

  const copy = async () => {
    if (!paths) return;
    try {
      await navigator.clipboard.writeText(diagnosticsText(paths, harnesses, probes));
      setStatus("Diagnostics copied.");
    } catch { setStatus("Couldn’t copy diagnostics."); }
  };
  const open = async () => {
    try {
      await window.terret.openLogsFolder();
      setStatus("");
    } catch { setStatus("Couldn’t open the logs folder."); }
  };

  return <div className="diagnostics">
    {!offline && paths && <dl className="diagnostic-details selectable">
      {diagnosticRows(paths, harnesses, probes).map(([label, value]) => <Fragment key={label}><dt>{label}</dt><dd>{value}</dd></Fragment>)}
    </dl>}
    <div className="diagnostic-actions">
      <Button variant="gray" onClick={() => void open()}>Open logs folder</Button>
      <Button variant="gray" disabled={!paths} onClick={() => void copy()}>Copy diagnostics</Button>
    </div>
    <div className="form-help" role="status">{status}</div>
  </div>;
}
