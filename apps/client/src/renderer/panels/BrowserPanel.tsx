import type { BrowserControl, BrowserState } from "@terret/protocol";
import { ArrowLeft, ArrowRight, Ellipsis, ExternalLink, Globe, Plus, RotateCw, Trash2, X } from "lucide-react";
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { useWorkspace } from "../state/workspace.ts";
import { moveControlFocus } from "../ui/control-focus.ts";
import { Menu, Popover } from "../ui/Popover.tsx";
import { IconButton } from "../ui/primitives.tsx";
import "./browser.css";
import { BrowserAccess } from "./BrowserAccess.tsx";

export function BrowserPanel({ sessionId }: { sessionId: string }) {
  const [state, setState] = useState<BrowserState>();
  const [address, setAddress] = useState<string>();
  const [error, setError] = useState("");
  const surface = useRef<HTMLDivElement>(null);
  const activeTab = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const tab = state?.tabs.find(t => t.id === state.active);
  const send = useCallback((command: BrowserControl) => {
    if (command.type !== "show") setError("");
    void window.terret.browser(sessionId, command).then(result => {
      if (command.type !== "show") setState(result);
    }).catch(() => {
      if (command.type !== "show") setError("Couldn’t open this page. Check the address and permissions.");
    });
  }, [sessionId]);

  useLayoutEffect(() => {
    const unsubscribe = window.terret.onBrowser(next => { if (next.sessionId === sessionId) setState(next); });
    send({ type: "state" });
    const element = surface.current!;
    // Native content paints over the renderer, including modal and menu portals.
    let last = "";
    function place() {
      const rect = element.getBoundingClientRect();
      const covered = [...document.querySelectorAll(".popover-positioned")].some(popup => {
        const box = popup.getBoundingClientRect();
        return box.bottom > rect.top && box.top < rect.bottom && box.left < rect.right && box.right > rect.left;
      });
      const hidden = !rect.width || !rect.height || covered || document.querySelector('dialog[open], [role="dialog"], .sheet-backdrop');
      const bounds = hidden ? null : { x: Math.max(0, Math.round(rect.x)), y: Math.max(0, Math.round(rect.y)),
        width: Math.round(rect.width), height: Math.round(rect.height) };
      const key = JSON.stringify(bounds);
      if (key === last) return;
      last = key;
      send({ type: "show", bounds });
    }
    const resize = new ResizeObserver(place);
    resize.observe(element);
    const overlays = new MutationObserver(place);
    overlays.observe(document.body, { childList: true, subtree: true });
    window.addEventListener("resize", place);
    place();
    return () => {
      unsubscribe();
      overlays.disconnect();
      resize.disconnect();
      window.removeEventListener("resize", place);
      if (useWorkspace.getState().selectedSessionId === sessionId) send({ type: "show", bounds: null });
    };
  }, [sessionId, send]);

  useLayoutEffect(() => {
    activeTab.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [state?.active]);

  const submit = () => {
    let url = (address ?? tab?.url ?? "").trim();
    if (!url) return;
    if (!url.includes("://")) url = (/^(localhost|127\.0\.0\.1|\[::1\])([:/]|$)/i.test(url) ? "http://" : "https://") + url;
    send({ type: "navigate", url });
    setAddress(undefined);
    field.current?.blur();
  };
  return <div className="browser-panel">
    {tab && <div className="browser-row">
      <div className="browser-tabs" role="group" aria-label="Browser tabs"
        onKeyDown={event => moveControlFocus(event, "button[aria-pressed]", "horizontal", true)}>
        {state?.tabs.map(item => <div className="browser-tab" key={item.id} ref={item.id === state.active ? activeTab : undefined} data-selected={item.id === state.active}>
          <button aria-pressed={item.id === state.active} title={item.title}
            onClick={() => { setAddress(undefined); send({ type: "select", tabId: item.id }); }}>{item.title}</button>
          <IconButton small size={14} icon={X} label={"Close tab " + item.title} onClick={() => { setAddress(undefined); send({ type: "close", tabId: item.id }); }} />
        </div>)}
      </div>
      <IconButton icon={Plus} label="New tab" onClick={() => { setAddress(undefined); send({ type: "new" }); field.current?.focus(); }} />
    </div>}
    <form className="browser-row" onSubmit={e => { e.preventDefault(); submit(); }}>
      <IconButton icon={ArrowLeft} label="Back" disabled={!tab?.back} onClick={() => send({ type: "back" })} />
      <IconButton icon={ArrowRight} label="Forward" disabled={!tab?.forward} onClick={() => send({ type: "forward" })} />
      <IconButton icon={RotateCw} label="Reload" disabled={!tab?.url} onClick={() => send({ type: "reload" })} />
      <input ref={field} aria-label="Website address" autoComplete="off" spellCheck={false} placeholder="Enter an address"
        value={address ?? tab?.url ?? ""} onChange={e => setAddress(e.target.value)} onFocus={e => e.currentTarget.select()}
        onBlur={() => setAddress(undefined)} onKeyDown={e => { if (e.key === "Escape") e.currentTarget.blur(); }} />
      <Popover side="top" align="end" width={244} trigger={({ open, toggle }) =>
        <IconButton icon={Ellipsis} label="Browser options" aria-haspopup="menu" aria-expanded={open} onClick={toggle} />}>
        {close => <Menu role="menu" items={[
          { id: "external", label: "Open externally", icon: <ExternalLink size={14} />, disabled: !tab?.url },
          { id: "clear", label: "Clear public browser data…", icon: <Trash2 size={14} />, danger: true, separatorBefore: true },
        ] as const} onSelect={type => { close(); send({ type }); }} />}
      </Popover>
    </form>
    {(error || tab?.error || tab?.loading || tab?.local) && <div className="browser-hint" role="status">
      {error || tab?.error || (tab?.loading ? "Loading…" : "Local tab · Temporary sign-in")}
    </div>}
    {state && <BrowserAccess key={state.active} state={state} send={send} />}
    <div className="browser-surface" ref={surface}>
      {!tab?.url && <div className="browser-blank">
        <Globe size={28} strokeWidth={1.5} />
        <strong>Open a website</strong>
        <span>Enter a website or local development URL in the address bar.</span>
        <span>Public sign-ins are shared across chats. Local tabs start fresh.</span>
      </div>}
    </div>
  </div>;
}
