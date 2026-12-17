import type { FileChange } from "@terret/protocol";
import { useMemo, useState, type KeyboardEvent, type MouseEvent } from "react";
import { Button } from "./primitives.tsx";
import { includesLine, reviewComment, splitDiffLines, type DiffLayout, type DiffLine, type DiffSide, type LineRange, type ReviewComment } from "./diff-lines.ts";

import "./diff.css";

const PAGE = 80;

export function DiffView({ change, lines, layout, onOpenLine, onComment }: {
  change: FileChange; lines: DiffLine[]; layout: DiffLayout; onOpenLine?(line: number): void; onComment?(comment: ReviewComment): void;
}) {
  const interactive = !!(onOpenLine || onComment);
  const [focused, setFocused] = useState<string>();
  const [limit, setLimit] = useState(PAGE);
  const [range, setRange] = useState<LineRange>();
  const [patch, setPatch] = useState(change.diff);
  if (patch !== change.diff) {
    setPatch(change.diff);
    setRange(undefined);
    setFocused(undefined);
  }
  const rows = useMemo(() => layout === "split" ? splitDiffLines(lines) : [], [layout, lines]);
  const length = layout === "split" ? rows.length : lines.length;
  const firstPair = rows.find(row => row.old?.old !== undefined || row.new?.new !== undefined);
  const firstLine = lines.find(line => line.old !== undefined || line.new !== undefined);
  const firstGutter = layout === "unified" ? "unified:" + firstLine?.id
    : firstPair?.old?.old !== undefined ? "old:" + firstPair.old.id : "new:" + firstPair?.new?.id;
  if (!length) return <p className="changes-binary">{change.diff.startsWith("Binary files ") ? "Binary file" : "No text changes."}</p>;

  function pick(line: DiffLine, side: DiffSide, extend: boolean) {
    setRange(last => ({ side, anchor: extend && last?.side === side ? last.anchor : line.id, end: line.id }));
  }
  function selectText(event: MouseEvent<HTMLDivElement>) {
    const selection = window.getSelection();
    if (!interactive || !selection || selection.isCollapsed) return;
    const cell = (node: Node | null) => (node instanceof Element ? node : node?.parentElement)?.closest<HTMLElement>("[data-line]");
    const first = cell(selection.anchorNode), last = cell(selection.focusNode);
    if (first && last && event.currentTarget.contains(first) && event.currentTarget.contains(last) && first.dataset.side === last.dataset.side) {
      setRange({ anchor: Number(first.dataset.line), end: Number(last.dataset.line), side: first.dataset.side as DiffSide });
    }
  }
  function navigate(event: KeyboardEvent<HTMLButtonElement>, side: DiffSide) {
    const button = event.currentTarget;
    const body = button.closest(".review-body")!;
    let target: HTMLButtonElement | undefined | null;
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      const next = event.key === "ArrowLeft" ? "old" : "new";
      target = button.closest(".review-pair")?.querySelector<HTMLButtonElement>(`[data-side="${next}"] > button`);
    } else {
      const gutters = Array.from(body.querySelectorAll<HTMLButtonElement>(`[data-side="${side}"] > button`));
      const index = gutters.indexOf(button);
      if (event.key === "ArrowUp") target = gutters[index - 1];
      else if (event.key === "ArrowDown") target = gutters[index + 1];
      else if (event.key === "Home") target = gutters[0];
      else if (event.key === "End") target = gutters.at(-1);
      else return;
    }
    event.preventDefault();
    if (!target) return;
    target.focus();
    if (event.shiftKey && target.dataset.gutter) {
      const [targetSide, id] = target.dataset.gutter.split(":") as [DiffSide, string];
      const from = Number(button.dataset.gutter?.split(":")[1]);
      setRange(last => ({ side: targetSide, anchor: last?.side === targetSide ? last.anchor : from, end: Number(id) }));
    }
  }
  function cell(line: DiffLine | undefined, side: DiffSide) {
    if (!line) return <span className="review-cell" />;
    const number = side === "unified" ? line.new ?? line.old : line[side];
    if (number === undefined) return <span className="review-heading">{line.text}</span>;
    const selected = range?.side === side && includesLine(range, line);
    const sign = line.kind === "add" ? "+" : line.kind === "del" ? "−" : " ";
    const changeType = line.kind === "add" ? "Added" : line.kind === "del" ? "Removed" : "";
    const gutter = side + ":" + line.id;
    const sideName = side === "old" || line.kind === "del" ? "Before" : "After";
    return <span className={`review-cell diff-${line.kind}`} data-selected={selected || undefined} data-line={line.id} data-side={side}>
      {interactive ? <button type="button" className="review-gutter" data-gutter={gutter}
        aria-label={[changeType, sideName + " line " + number].filter(Boolean).join(", ")}
        tabIndex={(focused ?? firstGutter) === gutter ? 0 : -1} onFocus={() => setFocused(gutter)}
        aria-pressed={!!selected} title="Select line. Use Shift with arrows or click to select a range."
        onKeyDown={e => navigate(e, side)} onClick={e => pick(line, side, e.shiftKey)}>{number}</button>
        : <span className="review-gutter">{number}{changeType && <span className="visually-hidden"> {changeType}</span>}</span>}
      <span aria-hidden="true">{sign}</span><span className="review-code">{line.text || " "}</span>
    </span>;
  }
  function addComment() {
    if (!range || !onComment) return;
    const comment = reviewComment(lines, range, change.path, change.movePath ?? change.path);
    if (comment) onComment(comment);
    setRange(undefined);
    window.getSelection()?.removeAllRanges();
  }
  const first = range && lines[Math.min(range.anchor, range.end)];
  const cited = first?.new ?? (first?.kind === "del"
    ? (layout === "split" ? rows : splitDiffLines(lines)).find(row => row.old === first)?.new?.new : undefined);
  return <div className="review-diff">
    {layout === "split" && <div className="review-sides"><span>Before</span><span>After</span></div>}
    <div key={patch} className="review-body selectable" onMouseUp={selectText}>
      {layout === "unified" ? lines.slice(0, limit).map(line => <div key={line.id}>{cell(line, "unified")}</div>) :
        rows.slice(0, limit).map((row, i) => row.heading ? <div key={i} className="review-heading">{row.heading.text}</div> :
          <div className="review-pair" key={i}>{cell(row.old, "old")}{cell(row.new, "new")}</div>)}
    </div>
    {length > limit && <Button onClick={() => setLimit(n => n + PAGE)}>Show more ({length - limit} rows left)</Button>}
    {cited && onOpenLine && <Button onClick={() => onOpenLine(cited)}>
      Open file at line {cited}</Button>}
    {range && onComment && <Button variant="gray" onClick={addComment}>Add review comment</Button>}
  </div>;
}
