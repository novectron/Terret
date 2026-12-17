import { useEffect, useRef, useState } from "react";
import type { RecalledPrompt } from "@terret/protocol";
import { Sheet, Button } from "../ui/primitives.tsx";

function matchPrompts(entries: readonly RecalledPrompt[], query: string) {
  const needle = query.trim().toLocaleLowerCase();
  return entries.filter(entry => entry.text.toLocaleLowerCase().includes(needle));
}

export function PromptHistorySheet({ entries, error, retry, onPick, onClose }: {
  entries: readonly RecalledPrompt[]; error?: string; retry?(): void;
  onPick(prompt: RecalledPrompt): void;
  onClose(): void;
}) {
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(30);
  const [index, setIndex] = useState(0);
  const field = useRef<HTMLInputElement>(null);
  const results = matchPrompts(entries, query);
  const selected = Math.max(0, Math.min(index, results.length - 1));
  const active = useRef<HTMLButtonElement>(null);
  useEffect(() => { field.current?.focus(); }, []);
  useEffect(() => { active.current?.scrollIntoView({ block: "nearest" }); }, [selected, query]);
  return <Sheet title="Prompt history" onClose={onClose} status={<div className="prompt-history-search">
    <input data-prompt-history-keys="" ref={field} type="search" aria-label="Search earlier prompts" placeholder="Search earlier prompts"
      value={query} onChange={e => { setQuery(e.target.value); setIndex(0); setLimit(30); }}
      onKeyDown={e => {
        if (e.nativeEvent.isComposing) return;
        if (e.key === "ArrowDown" || (e.ctrlKey && e.key.toLowerCase() === "r")) {
          e.preventDefault(); setIndex(Math.min(selected + 1, results.length - 1)); setLimit(n => Math.max(n, selected + 2));
        } else if (e.key === "ArrowUp") {
          e.preventDefault(); setIndex(Math.max(0, selected - 1));
        } else if (e.key === "Enter" && results[selected]) {
          e.preventDefault(); onPick(results[selected]);
        }
      }} />
    <div role="status">{results.length ? <>{selected + 1} of {results.length}<span className="visually-hidden"> {results[selected]?.text}</span></> : error ? "Prompt history unavailable" : "No matching prompts"}</div>
  </div>}>
    {error && <p className="sheet-error" role="alert">{error} {retry && <button type="button" onClick={retry}>Retry</button>}</p>}
    {results.slice(0, limit).map((entry, i) => <button key={entry.text} type="button" ref={i === selected ? active : undefined}
      className={`menu-item ${i === selected ? "is-active" : ""}`} onClick={() => onPick(entry)}>
      <span className="menu-label prompt-history-preview">{entry.text}</span>
    </button>)}
    {limit < results.length && <Button variant="gray" onClick={() => setLimit(n => n + 30)}>Show more prompts</Button>}
  </Sheet>;
}
