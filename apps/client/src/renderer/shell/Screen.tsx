import type { ReactNode } from "react";
import { HarnessLogo } from "../ui/HarnessLogo.tsx";
import { SidebarToggle } from "./SidebarToggle.tsx";
import "./screen.css";
import "./title-bar.css";

/** A page that isn't a conversation. A panel may follow it in the layout. */
export function Screen({ title, actions, children }: { title: string; actions?: ReactNode; children: ReactNode }) {
  return <div className="main-column">
    <header className="titlebar drag">
      <SidebarToggle />
      <div className="titlebar-center"><h1 className="titlebar-title">{title}</h1></div>
      {actions && <div className="titlebar-trailing no-drag">{actions}</div>}
    </header>
    <main className="screen" aria-label={title}><div className="screen-content">{children}</div></main>
  </div>;
}

export function ScreenSection({ title, children }: { title: string; children: ReactNode }) {
  return <section className="screen-section" aria-label={title}><h2>{title}</h2>{children}</section>;
}

/** An entry with the agent it belongs to. With onSelect, the whole text opens the entry. */
export function ScreenRow({ harness, title, detail, detailTitle, accessory, selected, onSelect, actions }: {
  harness?: string; title: string; detail: ReactNode; detailTitle?: string; accessory?: ReactNode;
  selected?: boolean; onSelect?(): void; actions?: ReactNode;
}) {
  const content = <>
    {harness && <HarnessLogo harness={harness} />}
    <span className="screen-row-text"><span title={title}>{title}</span><small title={detailTitle}>{detail}</small></span>
    {accessory && <small className="screen-row-accessory">{accessory}</small>}
  </>;
  return <li className="screen-row">
    {onSelect ? <button type="button" className="screen-row-main" aria-pressed={selected} onClick={onSelect}>{content}</button>
      : <div className="screen-row-main">{content}</div>}
    {actions}
  </li>;
}
