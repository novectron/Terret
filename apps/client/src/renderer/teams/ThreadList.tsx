import { useAction } from "../ui/use-action.ts";
import type { TeamDetail, TeamThread } from "@terret/protocol";
import { Hash, LockKeyhole, MoreHorizontal, Plus, X } from "lucide-react";
import { useCallback, useState } from "react";
import { useConnection } from "../state/connection.ts";
import { Menu, Popover } from "../ui/Popover.tsx";
import { Button, IconButton, Sheet, SheetActions } from "../ui/primitives.tsx";
import { FloatingError, threadName } from "./TeamBits.tsx";

export function ThreadList({ team, threads, selected, select, filter, clear }: {
  team: TeamDetail; threads: TeamThread[]; selected?: string; select(name: string): void; filter?: string; clear(): void;
}) {
  const client = useConnection(s => s.client)!;
  const act = useAction();
  const [name, setName] = useState<string | null>(null);
  const groups = [{ label: "Threads", items: threads.filter(t => !t.dm) }, { label: "Direct messages", items: threads.filter(t => t.dm) }];
  const create = () => {
    const value = name?.trim();
    if (value) void act.act(async () => { const t = await client.request("team.createThread", { teamId: team.id, name: value }); setName(null); select(t.name); });
  };
  return <nav className="thread-list" aria-label="Team threads">
    {filter && <div className="thread-filter">DMs with {filter}<IconButton icon={X} size={12} label="Show all threads" onClick={clear} /></div>}
    <div className="thread-list-head">
      <span className="section-header thread-list-label">Threads</span>
      <select className="thread-select" aria-label="Select thread" value={selected ?? ""} onChange={e => select(e.target.value)}>
        {groups.map(g => <optgroup key={g.label} label={g.label}>{g.items.map(t => <option value={t.name} key={t.name}>{threadName(t, team)}</option>)}</optgroup>)}
      </select>
      {!filter && <IconButton icon={Plus} size={14} label="New thread" onClick={() => { act.reset(); setName(""); }} />}
    </div>
    {!filter && name !== null && <form className="thread-new" onSubmit={e => { e.preventDefault(); create(); }}>
      <input className="request-input" aria-label="Thread name" placeholder="Thread name" value={name} autoFocus disabled={act.pending}
        onChange={e => setName(e.target.value)} onKeyDown={e => { if (e.key === "Escape") { e.stopPropagation(); setName(null); } }}
        onBlur={() => { if (!name.trim() && !act.pending) setName(null); }} />
      {act.error && <p className="sheet-error" role="alert">{act.error}</p>}
    </form>}
    <div className="thread-links">
      {groups.filter(g => g.items.length).map(g => <section key={g.label}>
        {g.label !== "Threads" && <div className="section-header">{g.label}</div>}
        {g.items.map(t => <button type="button" key={t.name} className="list-row" aria-current={t.name === selected} title={threadName(t, team)} onClick={() => select(t.name)}>
          {t.dm ? <LockKeyhole size={13} className="icon" /> : <Hash size={14} className="icon" />}
          <span className="label">{threadName(t, team)}</span>{t.unreadCount > 0 && <span className="accessory" aria-label={t.unreadCount + " unread"}>{t.unreadCount}</span>}
        </button>)}
      </section>)}
    </div>
  </nav>;
}

/** Thread settings: Planning in this thread and, for threads you started, closing it. */
export function ThreadMenu({ team, thread }: { team: TeamDetail; thread: TeamThread }) {
  const client = useConnection(s => s.client)!;
  const act = useAction();
  const [closing, setClosing] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const dismiss = useCallback(() => setDismissed(true), []);
  const closable = thread.source === "user" && thread.name !== "general";
  return <>
    <Popover side="bottom" align="end" width={280} trigger={({ open, toggle }) =>
      <IconButton icon={MoreHorizontal} label="Thread options" aria-expanded={open} aria-haspopup="menu" aria-busy={act.pending} onClick={toggle} />}>
      {close => <Menu role="menu" items={[
        { id: "planning" as const, label: "Planning in this thread", description: "Members here agree on a plan before changing files.", selected: thread.planning, disabled: act.pending },
        ...closable ? [{ id: "close" as const, label: "Close thread…", danger: true }] : [],
      ]} onSelect={id => {
        close();
        setDismissed(false);
        if (id === "close") setClosing(true);
        else void act.act(() => client.request("team.setPlanning", { teamId: team.id, scope: "thread", thread: thread.name, on: !thread.planning }));
      }} />}
    </Popover>
    {act.error && !closing && !dismissed && <FloatingError message={act.error} dismiss={dismiss} />}
    {closing && <Sheet title={"Close #" + thread.name + "?"} confirm busy={act.pending} onClose={() => { act.reset(); setClosing(false); }}>
      <p className="sheet-text">The conversation stays available to read.</p>
      {act.error && <p className="sheet-error" role="alert">{act.error}</p>}
      <SheetActions><Button variant="filled" disabled={act.pending} onClick={() => void act.act(async () => {
        await client.request("team.closeThread", { teamId: team.id, thread: thread.name }); setClosing(false);
      })}>Close thread</Button></SheetActions>
    </Sheet>}
  </>;
}
