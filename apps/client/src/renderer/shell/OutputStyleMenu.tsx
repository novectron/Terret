import { Button } from "../ui/primitives.tsx";
import type { outputStyleChoices } from "../state/composer-adapters.ts";
import { ChevronLeft } from "lucide-react";
import { Menu } from "../ui/Popover.tsx";

export function OutputStyleMenu({ choices, onBack, onSelect, draft }: {
  choices: NonNullable<ReturnType<typeof outputStyleChoices>>; onBack?(): void; onSelect(style: string): void; draft?: boolean;
}) {
  return <div onKeyDown={e => { if (e.key === "ArrowLeft") onBack?.(); }}>
    {onBack && <Button onClick={onBack} aria-label="Back to session actions">
      <ChevronLeft size={14} /> Output style
    </Button>}
    <Menu role="menu" header={onBack ? undefined : "Output style"} items={choices.items} onSelect={onSelect} />
    <p className="menu-note">{draft ? "Applies when you start this session." : "Saved in local settings for this project folder."}</p>
  </div>;
}
