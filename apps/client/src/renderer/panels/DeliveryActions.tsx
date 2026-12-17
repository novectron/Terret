import type { SessionSummary } from "@terret/protocol";
import { useState } from "react";
import { ChevronDown } from "lucide-react";
import { Menu, Popover } from "../ui/Popover.tsx";
import { Button } from "../ui/primitives.tsx";
import { hasActiveStatus } from "./session-availability.ts";
import { HandoffSheet } from "./HandoffSheet.tsx";

export function DeliveryActions({ session, repo, changed }: { session: SessionSummary; repo: boolean; changed(): void }) {
  const [sheet, setSheet] = useState(false);
  const idle = !session.busy && !hasActiveStatus(session.status);
  const canMove = repo && !session.worktree && !session.sharedWorktree;
  return <>
    {canMove && <Popover align="end" trigger={({ open, toggle }) => <Button aria-expanded={open} aria-haspopup="menu" onClick={toggle}>
      More <ChevronDown size={12} /></Button>}>
      {close => <Menu role="menu" items={[{ id: "handoff", label: "Move to a worktree…", disabled: !idle }]} onSelect={() => { close(); setSheet(true); }} />}
    </Popover>}
    {sheet && <HandoffSheet session={session} close={() => { setSheet(false); changed(); }} />}
  </>;
}
