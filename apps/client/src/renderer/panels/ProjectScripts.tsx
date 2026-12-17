import { ChevronDown } from "lucide-react";
import { useEffect, useState } from "react";
import { ScriptName, type ProjectScripts, type ResultOf } from "@terret/protocol";
import { useConnection } from "../state/connection.ts";
import { useRequest } from "../state/use-request.ts";
import { useUi } from "../state/ui.ts";
import { Button, Sheet, SheetActions } from "../ui/primitives.tsx";
import { Menu, Popover } from "../ui/Popover.tsx";
import { useAction } from "../ui/use-action.ts";

const labels = { dev: "Dev", test: "Test", build: "Build" };

export function ScriptsSheet({ projectId, close }: { projectId: string; close(): void }) {
  const client = useConnection(s => s.client);
  const [scripts, setScripts] = useState<ProjectScripts>();
  const [suggested, setSuggested] = useState<ProjectScripts>({});
  const { act, error, pending, setError } = useAction();
  useRequest([client, projectId], () => client?.request("project.scripts", { projectId }),
    data => { setScripts(data.saved); setSuggested(data.suggested); }, setError);
  async function save() {
    if (!client || !scripts) return;
    const values = Object.fromEntries(Object.entries(scripts).filter(([, value]) => value?.trim()));
    await client.request("project.setScripts", { projectId, scripts: values });
    close();
  }
  return <Sheet title="Project scripts" onClose={close} busy={pending} confirm>
    <p className="sheet-text">Save PowerShell commands on this PC. They run in the selected working folder when you choose them in Terminal.</p>
    {scripts && ScriptName.options.map(name => <div className="script-command" key={name}>
      <label htmlFor={"script-" + name}>{labels[name]}</label>
      <input className="request-input mono" placeholder={suggested[name] || "No command"} maxLength={8000}
        id={"script-" + name} value={scripts[name] ?? ""} disabled={pending} onChange={e => setScripts({ ...scripts, [name]: e.target.value })} />
      {suggested[name] && !scripts[name] && <Button disabled={pending} aria-label={"Use " + suggested[name]} onClick={() => {
        setScripts({ ...scripts, [name]: suggested[name] });
        document.getElementById("script-" + name)?.focus();
      }}>Use suggestion</Button>}
    </div>)}
    {error && <p role="alert" className="sheet-error">{error}</p>}
    <SheetActions><Button variant="filled" disabled={!scripts || pending || !client} onClick={() => void act(save)}>Save</Button></SheetActions>
  </Sheet>;
}

export function ScriptLauncher({ projectId, sessionId, scope, cwd }: {
  projectId: string; sessionId?: string; scope: string; cwd: string;
}) {
  const client = useConnection(s => s.client);
  const [editing, setEditing] = useState(false);
  const [result, setResult] = useState<ResultOf<"project.scripts">>();
  const [revision, refresh] = useState(0);
  const { act, error, pending, setError } = useAction();
  useEffect(() => client?.on("project.scriptsChanged", e => {
    if (e.projectId === projectId) refresh(n => n + 1);
  }), [client, projectId]);
  useRequest([client, projectId, revision], () => client?.request("project.scripts", { projectId }), setResult, setError);
  async function run(name: ScriptName) {
    if (!client) return;
    const launchId = crypto.randomUUID();
    const { terminalId, script } = await client.request("terminal.open", {
      key: launchId, launchId, cwd, cols: 90, rows: 24, launch: { purpose: "script", name, projectId, sessionId },
    });
    if (script) useUi.getState().openTerminal(scope, { ...script, title: labels[name], launchId, terminalId, attachOnly: true });
  }
  return <>
    <Popover align="start" trigger={({ toggle }) => <Button disabled={pending} onClick={toggle}>Scripts <ChevronDown size={12} /></Button>}>
      {close => <Menu<ScriptName | "edit"> role="menu" items={[
        ...ScriptName.options.filter(name => result?.saved[name]).map(id => ({ id, label: labels[id], description: result?.saved[id] })),
        { id: "edit", label: "Project scripts…" },
      ]} onSelect={id => { close(); if (id === "edit") setEditing(true); else void act(() => run(id)); }} />}
    </Popover>
    {editing && <ScriptsSheet projectId={projectId} close={() => setEditing(false)} />}
    {error && <Sheet title="Project script" onClose={() => setError("")}><p role="alert" className="sheet-error">{error}</p></Sheet>}
  </>;
}
