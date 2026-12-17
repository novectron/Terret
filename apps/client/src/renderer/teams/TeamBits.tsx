import { useWindowShortcuts } from "../state/shortcuts.ts";
import type { Presence, TeamDetail, TeamThread } from "@terret/protocol";
import { X } from "lucide-react";
import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { IconButton } from "../ui/primitives.tsx";
import { WorkingIndicator } from "../ui/WorkingIndicator.tsx";
import { useAction } from "../ui/use-action.ts";
import { memberName } from "./review.ts";

export function PresenceDot({ presence, label = false, sidebarHarness }: { presence: Presence; label?: boolean; sidebarHarness?: string }) {
  if (presence === "working" && sidebarHarness !== undefined) return <WorkingIndicator sidebar harness={sidebarHarness} />;
  const name = presence[0]!.toUpperCase() + presence.slice(1);
  return <span className="team-presence" title={name}>
    <span className="status-dot" data-presence={presence} role={label ? undefined : "img"} aria-label={label ? undefined : name} />
    {label && name}
  </span>;
}

export function threadName(thread: TeamThread, team: TeamDetail) {
  if (thread.name === "general") return "General";
  if (!thread.dm) return thread.name;
  return thread.members.map(id => memberName(team, id)).join(" & ");
}

export function MemberInitial({ name }: { name: string }) {
  return <span className="member-initial" aria-hidden>{name.trim()[0]?.toUpperCase()}</span>;
}

/** A team's display title: the Goal often ends with a full stop, which a title doesn't need. */
export function teamTitle(name: string) {
  return name.trim().replace(/(?<!\.)\.$/, "");
}

/** One place in the header shows the latest failure from its menus and avatars. */
export const HeaderError = createContext<(message: string) => void>(() => {});

/** A team action whose failure is shown in the header's error slot. */
export function useReportedAction() {
  const action = useAction();
  const { error } = action;
  const show = useContext(HeaderError);
  useEffect(() => { if (error) show(error); }, [error, show]);
  return action;
}

/** A failure note that floats under its control and goes away on its own, unless it's being read. */
export function FloatingError({ message, dismiss }: { message: string; dismiss(): void }) {
  const [held, setHeld] = useState(false);
  const note = useRef<HTMLParagraphElement>(null);
  // Focus was on the control that failed when the note appeared; return it there.
  const origin = useRef(document.activeElement as HTMLElement | null);
  const close = useCallback(() => {
    if (note.current?.contains(document.activeElement)) origin.current?.focus();
    dismiss();
  }, [dismiss]);
  useWindowShortcuts({ dismissError: close });
  useEffect(() => {
    if (held) return;
    const timer = setTimeout(close, 8000);
    return () => clearTimeout(timer);
  }, [message, held, close]);
  return <p className="team-header-error" role="alert" ref={note} onMouseEnter={() => setHeld(true)} onMouseLeave={() => setHeld(false)}
    onFocus={() => setHeld(true)} onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setHeld(false); }}>
    <span>{message}</span><IconButton icon={X} size={12} label="Dismiss" onClick={close} /></p>;
}
