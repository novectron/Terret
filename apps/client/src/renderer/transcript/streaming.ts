import { prefersReducedMotion } from "../ui/motion.ts";
import { useEffect, useRef, useState } from "react";

export function revealStep(backlog: number, elapsed: number) {
  return Math.min(backlog, Math.max(1, Math.ceil(backlog * Math.min(32, elapsed) / 150)));
}

/** Keep definitions, containers and other document-wide Markdown intact. */
export function markdownBlocks(text: string, math = false) {
  if (/\[\^|\]:|^ {0,3}</m.test(text)) return [text];
  const blocks: string[] = [];
  let fence = "", topLevelFence = false, start = 0, offset = 0, blank = false, closedFence = false;
  for (const line of text.split("\n")) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line) ??
      (math ? /^ {0,3}(\${2,})([^$]*)$/.exec(line) : null);
    if (fence) {
      if (marker && marker[1]!.startsWith(fence) && !marker[2]!.trim()) { fence = ""; closedFence = topLevelFence; }
    } else if (!line.trim()) blank = true;
    else {
      if (blank && offset > start && !/^[ \t]/.test(line) && (closedFence || !/^(?:(?:[-*+]|\d+[.)])(?:\s|$)|>)/.test(line))) {
        blocks.push(text.slice(start, offset)); start = offset;
      }
      blank = false; closedFence = false;
      if (marker && !(marker[1]![0] === "`" && marker[2]!.includes("`"))) {
        fence = marker[1]!;
        topLevelFence = line.startsWith(fence);
      }
    }
    offset += line.length + 1;
  }
  blocks.push(text.slice(start));
  return blocks;
}

/** A cut that never splits a surrogate pair. */
function safeCut(text: string, at: number) {
  const code = text.charCodeAt(at - 1);
  return code >= 0xd800 && code <= 0xdbff ? at + 1 : at;
}

/**
 * Streamed text grows by a paced prefix, so new words appear in place instead of as a blank
 * area that fills in later. Text that arrived before the row mounted (a reopened chat, a static render)
 * shows at once; only new text is paced.
 */
export function useRevealedText(text: string, id: string | undefined) {
  const [, render] = useState(0);
  const shown = useRef(text.length);
  const target = useRef(text);
  target.current = text;
  const reduced = prefersReducedMotion();
  // The loop runs only while text is still hidden, and restarts when a delta arrives.
  useEffect(() => {
    if (!id) return;
    if (reduced) { shown.current = text.length; return; }
    if (shown.current >= text.length) return;
    let frame = 0, last = 0;
    function tick(time: number) {
      const length = target.current.length, cursor = shown.current;
      const next = Math.min(length, cursor + revealStep(length - cursor, last ? time - last : 16));
      last = time;
      if (next !== cursor) { shown.current = next; render(n => n + 1); }
      if (next < length) frame = requestAnimationFrame(tick);
    }
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [id, text, reduced]);
  if (!id || reduced) return text;
  return text.slice(0, safeCut(text, Math.min(text.length, shown.current)));
}
