/** Use ranges so a match across Markdown emphasis keeps its original elements and selection. */
export function highlightMatch(row: HTMLElement, query: string) {
  const blockElements = "p, h1, h2, h3, h4, h5, h6, li, th, td, pre, blockquote, .markdown, .user-chip";
  const hiddenElements = "button:not(.user-chip, .link-button), [aria-hidden=true], [inert]";
  const nodes: { node: Text; offset: number }[] = [];
  const walk = document.createTreeWalker(row, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
  let body = "";
  let previousBlock: Element | null = null;
  for (let node = walk.nextNode(); node; node = walk.nextNode()) {
    if (node instanceof HTMLBRElement && !node.closest(hiddenElements)) body += " ";
    if (!(node instanceof Text) || !node.length || node.parentElement?.closest(hiddenElements)) continue;
    const block = node.parentElement?.closest(blockElements) ?? null;
    // The server searches with spaces between Markdown blocks, including separately rendered reply paragraphs.
    if (block !== previousBlock && body) body += " ";
    previousBlock = block;
    nodes.push({ node, offset: body.length });
    body += node.data;
  }
  // RegExp's Unicode case folding keeps offsets in the original string.
  const pattern = query.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
  if (!pattern) return;
  const ranges = new Highlight();
  let first: Range | undefined;
  let n = 0;
  for (const match of body.matchAll(new RegExp(pattern, "giu"))) {
    const start = match.index, end = start + match[0].length;
    while (nodes[n + 1] && nodes[n + 1]!.offset <= start) n++;
    const from = nodes[n]!;
    while (nodes[n + 1] && nodes[n + 1]!.offset < end) n++;
    const to = nodes[n]!;
    const range = new Range();
    range.setStart(from.node, start - from.offset);
    range.setEnd(to.node, end - to.offset);
    first ??= range;
    ranges.add(range);
  }
  CSS.highlights.set("conversation-find", ranges);
  return first;
}
