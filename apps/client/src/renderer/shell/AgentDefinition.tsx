import { useAction } from "../ui/use-action.ts";
import { useHarnessInfo } from "../state/workspace.ts";
import { useRequest } from "../state/use-request.ts";
import type { AgentScope, ExtensionRow } from "@terret/protocol";
import { useState } from "react";
import { useConnection } from "../state/connection.ts";
import { Button, DestructiveSheet, FormRow, SheetActions } from "../ui/primitives.tsx";

export function AgentDefinition({ row, harness, projectId, sessionId, close }: { harness: string; row?: ExtensionRow; projectId?: string; sessionId?: string; close(message?: string): void }) {
  const client = useConnection(s => s.client);
  const [scope, setScope] = useState<AgentScope>(row ? row.scope === "project" ? "project" : "user" : projectId || sessionId ? "project" : "user");
  const [filename, setFilename] = useState(row?.agentFile ?? "");
  const template = useHarnessInfo(harness)?.capabilities.presentation?.agentFile;
  const [text, setText] = useState(template?.template ?? "");
  const [version, setVersion] = useState(row ? "" : "missing");
  const [crlf, setCrlf] = useState(false);
  const { pending: busy, error, setError, act: perform } = useAction();
  const [deleting, setDeleting] = useState(false);
  const existingFile = row?.agentFile;
  useRequest([client, harness, row, scope, projectId, sessionId], () => client && existingFile ? client.request("extensions.agentRead", { harness, projectId, sessionId, scope, filename: existingFile }) : undefined,
    data => {
      if (data.version === "missing") throw new Error("This file was removed. Refresh the list.");
      setCrlf(data.text.includes("\r\n"));
      setText(data.text);
      setVersion(data.version);
    }, setError);
  async function save(remove = false) {
    if (!client || !version) return;
    await perform(async () => {
      const message = await client.request("extensions.agentSave", { harness, projectId, sessionId, scope, filename,
        version, text: remove ? null : crlf ? text.replace(/\r?\n/g, "\r\n") : text });
      close(message);
    });
  }
  return <section className="form-group">
    <FormRow label="Scope"><select aria-label="Agent scope" disabled={!!row || busy} value={scope} onChange={e => setScope(e.target.value as AgentScope)}>
      <option value="user">User</option>{(projectId || sessionId) && <option value="project">Project</option>}
    </select></FormRow>
    <FormRow label="Filename"><input aria-label="Agent filename" className="shell-field request-input" value={filename} placeholder={template?.placeholder}
      disabled={!!row || busy} onChange={e => setFilename(e.target.value)} /></FormRow>
    <FormRow label="Agent definition" stacked help={row?.file}>
      <textarea aria-label="Agent definition" className="shell-field request-input instruction-editor" rows={12} value={text} disabled={!version || busy}
        onChange={e => setText(e.target.value)} />
    </FormRow>
    {deleting && <DestructiveSheet title={"Delete " + filename + "?"} action="Delete file"
      disabled={busy || !version} onClose={() => setDeleting(false)} onConfirm={() => save(true)} />}
    <SheetActions>
      <Button variant="gray" disabled={busy} onClick={() => close()}>Cancel</Button>
      {row && <Button variant="gray" disabled={busy || !version} onClick={() => setDeleting(true)}>Delete…</Button>}
      <Button variant="filled" disabled={busy || !filename || !version} onClick={() => void save()}>Save</Button>
    </SheetActions>
    {error && <p role="alert" className="sheet-error">{error}</p>}
  </section>;
}
