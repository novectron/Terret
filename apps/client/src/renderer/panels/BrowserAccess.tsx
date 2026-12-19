import { useState } from "react";
import type { BrowserControl, BrowserState } from "@terret/protocol";
import { useConnection } from "../state/connection.ts";
import { effectiveCapabilities } from "../state/effective-capabilities.ts";
import { useWorkspace } from "../state/workspace.ts";
import { Button } from "../ui/primitives.tsx";
import { useBrowserPointer } from "./use-browser-pointer.ts";

export function BrowserAccess({ state, send }: { state: BrowserState; send(action: BrowserControl): void }) {
  const enabled = useConnection(s => s.settings?.integrations.enabled);
  const info = useWorkspace(s => {
    const chat = s.sessions[state.sessionId];
    return s.harnesses.find(h => h.id === chat?.harness);
  });
  const chat = useWorkspace(s => s.sessions[state.sessionId]);
  useBrowserPointer(state.sessionId, info?.id, info?.displayName);
  const [review, setReview] = useState<string>();
  const tab = state.tabs.find(t => t.id === state.active);
  if (!enabled || !chat || !(chat.terretTools ?? effectiveCapabilities(info).terretTools)) return null;
  const origin = tab && !tab.loading && !tab.error && tab.url ? new URL(tab.url).origin : "";
  const pending = state.pending;
  const allowed = state.access === "allowed";
  const paused = state.access === "paused";
  if (!origin && !allowed && !paused && !pending) return null;
  return <div className="browser-access">
    {pending && <div className="browser-prompt" role="status">
      <strong>{pending.origin}</strong> {pending.label}
      <div className="browser-actions">
        <Button variant="gray" onClick={() => send({ type: "answer", requestId: pending.requestId, allow: false })}>Deny</Button>
        <Button variant="filled" onClick={() => send({ type: "answer", requestId: pending.requestId, allow: true })}>Allow once</Button>
      </div>
    </div>}
    {tab && origin && review === origin && <div className="browser-prompt">
      <strong>Allow {info?.displayName} in “{chat.title}” on {origin}?</strong>
      <div>The agent can read and interact with signed-in pages on this site. Page content can reach its provider.</div>
      <div className="browser-actions">
        <Button onClick={() => setReview(undefined)}>Cancel</Button>
        <Button variant="filled" onClick={() => { setReview(undefined); send({ type: "allow", tabId: tab.id, origin }); }}>Allow site</Button>
      </div>
    </div>}
    <div className="browser-actions">
      <span>{paused ? "You have control" : allowed ? info?.displayName + " · " + state.origins.length + (state.origins.length === 1 ? " site" : " sites") : "You have control"}</span>
      {origin && !state.origins.includes(origin) && review !== origin &&
        <Button variant="gray" onClick={() => setReview(origin)}>{paused ? "Return control" : allowed ? "Allow this site" : "Allow agent control"}</Button>}
      {allowed && <Button variant="gray" onClick={() => { setReview(undefined); send({ type: "take" }); }}>Take over</Button>}
      {(allowed || paused) && <Button onClick={() => { setReview(undefined); send({ type: "stop" }); }}>Stop</Button>}
    </div>
    {paused && <div role="status">Browser access paused in this chat. Other chats can still use shared sign-ins.</div>}
  </div>;
}
