import { Button } from "../ui/primitives.tsx";
import { useEffect, useRef, useState } from "react";
import { CodeBlock, CopyButton } from "../ui/CodeBlock.tsx";
import { allowsMermaidSource } from "./mermaid-source.ts";
import type { Diagram } from "./render-mermaid.ts";
import { useBlockChoice } from "./use-block-choice.ts";

export function MermaidBlock({ source, memoryKey }: { source: string; memoryKey?: string }) {
  const host = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  const [result, setResult] = useState<{ source: string; diagram?: Diagram }>();
  const wrap = useBlockChoice("wrap", memoryKey);
  const [showSource, setShowSource] = useBlockChoice("mermaid-source", memoryKey);
  const allowed = allowsMermaidSource(source);
  const diagram = result?.source === source ? result.diagram : undefined;
  const failed = !allowed || (result?.source === source && !diagram);

  useEffect(() => {
    if (!allowed || visible) return;
    const observer = new IntersectionObserver(entries => {
      if (entries.some(({ intersectionRect }) => intersectionRect.width > 0 && intersectionRect.height > 0)) {
        observer.disconnect();
        setVisible(true);
      }
    });
    observer.observe(host.current!);
    return () => observer.disconnect();
  }, [allowed, visible]);

  useEffect(() => {
    const el = host.current;
    if (!el || !visible || !allowed) return;
    let current = 0;
    async function update() {
      const revision = ++current;
      try {
        const { renderMermaid } = await import("./render-mermaid.ts");
        if (revision !== current) return;
        const diagram = await renderMermaid(source, el!);
        if (revision === current) setResult({ source, diagram });
      } catch {
        if (revision === current) setResult({ source });
      }
    }
    // The root owns the color scheme, and the chat can add or remove its palette in place.
    const observer = new MutationObserver(() => { void update(); });
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-palette", "data-reply-font", "style"] });
    const chat = el.closest(".content, [data-chat-harness]");
    if (chat) observer.observe(chat, { attributes: true, attributeFilter: ["data-chat-harness", "style"] });
    void update();
    return () => { current++; observer.disconnect(); };
  }, [source, allowed, visible]);

  return <div className="mermaid-block" ref={host}>
    {diagram ? <>
      <div className="mermaid-actions">
        <Button className="btn-small" aria-pressed={showSource} onClick={() => setShowSource(!showSource)}>Source</Button>
        <CopyButton text={source} label="Copy Mermaid source" />
      </div>
      {showSource ? <CodeBlock code={source} language="mermaid" wrapChoice={wrap} copy={false} /> :
        <img className="mermaid-image" src={diagram.url} alt={diagram.alt} width={diagram.width} height={diagram.height} />}
    </> : <>
      {failed && <p className="mermaid-note" role="status">Couldn’t render the Mermaid diagram.</p>}
      <CodeBlock code={source} language="mermaid" wrapChoice={wrap} />
    </>}
  </div>;
}
