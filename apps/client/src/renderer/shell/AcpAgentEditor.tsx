import { useAction } from "../ui/use-action.ts";
import { AcpAgent, isHarnessReady, type HarnessProbe } from "@terret/protocol";
import { X } from "lucide-react";
import { useState } from "react";
import { useConnection } from "../state/connection.ts";
import { Button, FormRow, IconButton, Sheet, SheetActions, Switch } from "../ui/primitives.tsx";

type Environment = [string, string][];

export function agentDefinition(fields: Omit<AcpAgent, "env">, rows: Environment) {
  const names = rows.map(([name]) => name.toUpperCase());
  if (names.some(name => name === "__PROTO__" || !name.trim()) || new Set(names).size !== names.length)
    throw new Error("Give each environment variable a unique name.");
  const result = AcpAgent.safeParse({ ...fields, env: Object.fromEntries(rows) });
  if (!result.success) {
    const issue = result.error.issues[0]!;
    if (issue.path[0] === "displayName") throw new Error("Enter a display name.");
    if (issue.path[0] === "env") throw new Error("Use ordinary variable names and keep credentials in the CLI.");
    throw new Error(issue.message);
  }
  return result.data;
}

export function AcpAgentEditor({ id, agent, close }: { id: string; agent?: AcpAgent; close(): void }) {
  const client = useConnection(s => s.state === "open" ? s.client : undefined);
  const [displayName, setName] = useState(agent?.displayName ?? "");
  const [command, setCommand] = useState(agent?.command ?? "");
  const [args, setArgs] = useState(agent?.args ?? []);
  const [rows, setRows] = useState<Environment>(Object.entries(agent?.env ?? {}));
  const [mcpConfigFile, setFile] = useState(agent?.mcpConfigFile);
  const [enabled, setEnabled] = useState(agent?.enabled ?? true);
  const { pending: busy, error, setError, act: perform } = useAction();
  const [result, setResult] = useState<HarnessProbe>();
  const [remove, setRemove] = useState(false);
  const act = async (action: "test" | "save" | "remove") => {
    if (!client || busy) return;
    await perform(async () => {
      setResult(undefined);
      const definition = action === "remove" ? null : agentDefinition({ displayName, command, args, enabled, mcpConfigFile }, rows);
      if (action === "test" && definition) {
        setResult(await client.request("harness.testAcp", { agent: definition }));
      } else {
        await useConnection.getState().updateSettings({ acpAgents: { [id]: definition } });
        close();
      }
    });
    setRemove(false);
  };
  return <Sheet title={agent ? "Edit ACP agent" : "Add ACP agent"} confirm busy={busy} onClose={close}>
    <div className="form-group acp-fields" inert={busy} onChange={() => { setError(""); setResult(undefined); }}>
      <FormRow label="Display name"><input className="settings-name" value={displayName} onChange={e => setName(e.target.value)} /></FormRow>
      <FormRow label="Executable" stacked help="Enter an installed command or the full path to its .exe file.">
        <input className="settings-name" spellCheck={false} value={command} onChange={e => setCommand(e.target.value)} />
      </FormRow>
      <FormRow label="MCP settings file" stacked help="Choose an existing JSON file this agent already reads with a top-level mcpServers object. Clearing this choice leaves the file untouched.">
        {mcpConfigFile && <span className="sheet-note">{mcpConfigFile}</span>}
        <Button onClick={() => void window.terret.pickMcpFile().then(file => { if (file) setFile(file); }).catch(() => setError("Could not choose a file."))}>Choose MCP settings file…</Button>
        {mcpConfigFile && <Button onClick={() => setFile(undefined)}>Clear</Button>}
      </FormRow>
      <FormRow label="Arguments" stacked help="Use one row per argument. Spaces are kept as entered.">
        {args.map((arg, i) => <div className="acp-entry" key={i}>
          <input className="settings-name" aria-label={`Argument ${i + 1}`} spellCheck={false} value={arg}
            onChange={e => setArgs(args.with(i, e.target.value))} />
          <IconButton icon={X} label={`Remove argument ${i + 1}`} onClick={() => setArgs(args.toSpliced(i, 1))} />
        </div>)}
        <Button variant="gray" onClick={() => setArgs([...args, ""])}>Add argument</Button>
      </FormRow>
      <FormRow label="Environment" stacked help="These values are saved in settings. Keep passwords, tokens and API keys in the CLI.">
        {rows.map(([name, value], i) => <div className="acp-entry" key={i}>
          <input className="settings-name" aria-label={`Variable name ${i + 1}`} placeholder="Name" value={name} spellCheck={false}
            onChange={e => setRows(rows.with(i, [e.target.value, value]))} />
          <input className="settings-name" aria-label={`Variable value ${i + 1}`} placeholder="Value" value={value} spellCheck={false}
            onChange={e => setRows(rows.with(i, [name, e.target.value]))} />
          <IconButton icon={X} label={`Remove variable ${i + 1}`} onClick={() => setRows(rows.toSpliced(i, 1))} />
        </div>)}
        <Button variant="gray" onClick={() => setRows([...rows, ["", ""]])}>Add variable</Button>
      </FormRow>
      <FormRow label="Enabled" help="Disabling keeps your saved conversations.">
        <Switch checked={enabled} onChange={e => setEnabled(e.target.checked)} />
      </FormRow>
    </div>
    {result && <p role="status" className="sheet-note">{isHarnessReady(result)
      ? "Connected" + (result.version ? " · " + result.version : "") : result.error || (!result.installed
        ? "Executable unavailable." : "Sign in using the agent’s CLI, then test again.")}</p>}
    {error && <p role="alert" className="sheet-error">{error}</p>}
    <SheetActions>
      {agent && <Button variant="destructive" disabled={busy || !client} onClick={() => setRemove(true)}>Remove…</Button>}
      <Button variant="gray" disabled={busy || !client} onClick={() => void act("test")}>Test connection</Button>
      <Button variant="filled" disabled={busy || !client} onClick={() => void act("save")}>Save</Button>
    </SheetActions>
    {remove && <Sheet title="Remove agent?" confirm busy={busy} onClose={() => setRemove(false)}>
      <p className="sheet-text">Saved chats will remain readable. Disable this agent instead if you want to resume them later.</p>
      <SheetActions><Button variant="destructive" disabled={busy} onClick={() => void act("remove")}>Remove</Button></SheetActions>
    </Sheet>}
  </Sheet>;
}
