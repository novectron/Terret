/** Mermaid can resolve resources while laying out a diagram, before there is SVG to sanitize. */
export function allowsMermaidSource(source: string) {
  return !/^\s*---(?:\s|$)/.test(source) &&
    !/%%\s*\{|@\s*\{|\\|&#|<(?!\/?(?:br|i)\s*\/?>)[a-z!/]|\b(?:url|image|(?:-webkit-)?image-set|src)\s*\(|@import\b/i.test(source);
}

/** An open code node includes every body line, including a closer with the wrong marker or indent. */
export function closedMermaidFence(source: string, code: string, position: import("unist").Position | undefined) {
  if (!position) return false;
  const authored = source.replace(/^\uFEFF/, "").slice(position.start.offset, position.end.offset);
  const open = /^(`{3,}|~{3,})/.exec(authored)?.[1];
  const close = /[\r\n][ \t>]*(`{3,}|~{3,})[ \t]*$/.exec(authored)?.[1];
  const bodyLines = code ? code.split(/\r\n|\r|\n/).length : 0;
  return !!open && !!close?.startsWith(open) && position.end.line - position.start.line > bodyLines;
}
