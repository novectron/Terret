import { CHATS_PROJECT_ID, type Continuation, type SessionSummary } from "@terret/protocol";
import { useEffect, useState } from "react";
import { client, useConnection } from "../state/connection.ts";
import { draftStore, setDrafts } from "../state/composer-drafts.ts";
import { effectiveCapabilities } from "../state/effective-capabilities.ts";
import { useWorkspace } from "../state/workspace.ts";
import { Button } from "../ui/primitives.tsx";
import { useDisplayPath } from "../ui/path-display.ts";
import { emptyDraft } from "./composer-input.ts";
import { errorText } from "../../shared/error-text.ts";

const instruction = "Continue the work in the referenced chat. Check recent messages, earlier decisions and the current files before editing.";

export async function continueChat(source: SessionSummary) {
  const state = useWorkspace.getState();
  const { schedules } = await client().request("schedules.list", {});
  const target = state.harnesses.find(h => h.id !== source.harness && state.probes[h.id]?.installed) ??
    state.harnesses.find(h => h.id === source.harness);
  if (!target) throw new Error("Choose an available agent.");
  const existing = draftStore.getState().drafts.new ?? emptyDraft;
  if (existing.goal || existing.plan || existing.attachments.length || existing.reviewComments?.length || existing.chats?.length ||
      existing.text.trim() || existing.terminalSelections?.length || existing.quotes?.length)
    throw new Error("Send or clear the existing new chat draft before switching agents.");
  const link: Continuation = { requestId: crypto.randomUUID(), sourceId: source.id, cwd: source.cwd,
    reset: source.rateLimitResetAt, held: source.limitResumeAt,
    schedules: schedules.flatMap(s => "sessionId" in s.target && s.target.sessionId === source.id && !s.paused && s.nextDue !== null
      ? [{ id: s.id, title: s.title, nextDue: s.nextDue, pause: false }] : []) };
  const access = useConnection.getState().settings?.integrations;
  const mention = access?.enabled && access.chatAccess !== "off" && effectiveCapabilities(target).terretTools && !source.deleteBlockedByTeam;
  state.newSession(source.projectId);
  draftStore.setState({ launch: { projectId: source.projectId, harness: target.id, harnessChosen: true, workspace: "local", continuation: link } });
  setDrafts({ new: mention ? { ...emptyDraft, text: instruction, chats: [{ id: source.id, title: source.title }] } : emptyDraft });
}

export function ContinuationPreview({ link, supported }: { link: Continuation; supported: boolean }) {
  const source = useWorkspace(s => s.sessions[link.sourceId]);
  const path = useDisplayPath();
  const attached = draftStore(s => s.drafts.new?.chats?.some(c => c.id === link.sourceId));
  const connection = useConnection(s => s.state === "open" ? s.client : undefined);
  const [waiting, setWaiting] = useState<number>();
  useEffect(() => {
    let current = true;
    if (!connection) return;
    void connection.request("session.queue.list", { sessionId: link.sourceId }).then(rows => {
      if (current) setWaiting(rows.length);
    }).catch(() => {});
    return () => { current = false; };
  }, [connection, link.sourceId]);
  useEffect(() => {
    if (attached && supported) return;
    setDrafts(drafts => {
      const d = drafts.new;
      if (!d || !attached && d.text !== instruction) return drafts;
      return { new: { ...d, chats: d.chats?.filter(c => c.id !== link.sourceId), text: d.text === instruction ? "" : d.text } };
    });
  }, [supported, attached, link.sourceId]);
  const branch = source?.worktree?.branch ?? source?.sharedWorktree?.branch;
  return <div className="continuation-preview">
    <strong>Continue from {source?.title ?? "Unavailable chat"}</strong>
    <div>{[path(link.cwd), branch].filter(Boolean).join(" · ")}</div>
    {!!waiting && <div>{waiting} queued {waiting === 1 ? "message stays" : "messages stay"} in the original chat.</div>}
    {(link.reset !== 0 || link.held !== null) && <div>Sending keeps the original chat paused until you resume it.</div>}
    {(!attached || !supported) && <div>No source mention. Provide instructions for the agent to use with the files.</div>}
    {!!link.schedules.length && <div>Upcoming tasks may edit the same files. Select tasks to pause when sending.</div>}
    {link.schedules.map(s => <label key={s.id}><input type="checkbox" checked={s.pause} onChange={() =>
      useWorkspace.getState().updateDraft({ continuation: { ...link,
        schedules: link.schedules.map(v => v.id === s.id ? { ...v, pause: !v.pause } : v) } })} />
      Pause {s.title} · {new Date(s.nextDue).toLocaleString()}</label>)}
    <Button className="cancel-switch" onClick={() => {
      draftStore.setState(state => ({ launch: { ...state.launch, continuation: undefined } }));
      setDrafts(drafts => {
        const d = drafts.new ?? emptyDraft;
        return { new: { ...d, chats: d.chats?.filter(c => c.id !== link.sourceId), text: d.text === instruction ? "" : d.text } };
      });
    }}>Cancel switch</Button>
  </div>;
}

export function ChatLinks({ session }: { session: SessionSummary }) {
  const sessions = useWorkspace(s => s.sessions);
  const [error, setError] = useState("");
  const parent = session.continuedFrom && sessions[session.continuedFrom];
  const limited = session.rateLimitResetAt !== 0 || session.limitResumeAt !== null;
  const run = (promise: Promise<unknown>) => { setError(""); void promise.catch(e => setError(errorText(e))); };
  return <>
    {parent && <Button onClick={() => useWorkspace.getState().select(parent.id)}>Continued from {parent.title}</Button>}
    {Object.values(sessions).filter(c => c.continuedFrom === session.id).map(c =>
      <Button key={c.id} onClick={() => useWorkspace.getState().select(c.id)}>Continued with {c.harness} · {c.title}</Button>)}
    {limited && !session.teamMember && !session.archived && session.projectId !== CHATS_PROJECT_ID && <>
      {session.rateLimitResetAt !== 0 && <label><input type="checkbox" checked={session.autoResume}
        onChange={() => run(client().request("session.setAutoResume", { sessionId: session.id, autoResume: !session.autoResume }))} />
        Resume automatically when the usage limit resets</label>}
      <Button variant="gray" onClick={() => run(continueChat(session))}>Continue with another agent</Button>
    </>}
    {error && <div role="alert">{error}</div>}
  </>;
}
