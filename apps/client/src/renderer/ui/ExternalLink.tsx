import type { MouseEvent, ReactNode } from "react";
import { useAction } from "./use-action.ts";

export function ExternalLink({ href, children }: { href: string; children: ReactNode }) {
  const { pending, error, act } = useAction();
  const open = (event: MouseEvent<HTMLAnchorElement>) => {
    if (event.type === "auxclick" && event.button !== 1) return;
    event.preventDefault();
    void act(() => window.terret.openExternal(href));
  };
  return <>
    <a href={href} target="_blank" rel="noopener noreferrer" aria-busy={pending || undefined}
      onClick={open} onAuxClick={open}>{children}</a>
    {error && <span className="sheet-error" role="alert"> {error}</span>}
  </>;
}
