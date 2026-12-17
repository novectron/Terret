import type { PhrasingContent, Root, RootContent } from "mdast";

const position = /(?::(\d+)(?::\d+|-\d+)?|#L(\d+)(?:C\d+|-L?\d+)?)$/i;
const filename = /^(?:[^<>:"/\\|?*\x00-\x1f]+\.[\p{L}\p{N}_-]+|(?:Dockerfile|Makefile|README|LICENSE)|\.[\p{L}\p{N}_.-]+)$/iu;

export function fileReference(value: string, inline = false) {
  if (!value || /[\x00-\x1f]/.test(value)) return;
  let path = value;
  if (!inline) {
    if (/^file:/i.test(path)) {
      try {
        const url = new URL(path);
        path = (url.host ? "//" + url.host : "") + url.pathname + url.hash;
      } catch { return; }
    }
    try { path = decodeURIComponent(path); } catch { /* Keep a literal percent in the name. */ }
  }
  path = path.replace(/^\/(?=[a-z]:[\\/])/i, "");
  const match = position.exec(path);
  if (match) path = path.slice(0, match.index);
  const drive = /^[a-z]:[\\/]/i.test(path);
  if (!path || (!drive && path.includes(":")) || /^[?#]/.test(path)) return;
  // A scheme followed by a number is still a scheme unless the basename looks like a file.
  if (match && !drive && !/[\\/]/.test(path) && !filename.test(path)) return;
  if (inline && !filename.test(path) && !/^(?:[a-z]:[\\/]|\.{0,2}[\\/]|[^<>:"/\\|?*\x00-\x1f]+[\\/])[^<>"|*?]+$/i.test(path)) return;
  return { path, line: Number(match?.[1] ?? match?.[2]) || 1 };
}

export function fileUrlTransform(url: string, key: string) {
  if (/^https?:\/\//i.test(url)) return url;
  return key === "href" && (url.startsWith("#") || fileReference(url)) ? url : "";
}

/** Work on Markdown nodes so links, fenced examples and code inside links keep their meaning. */
export function remarkFileLinks({ mentions = {}, prompt = false }: { mentions?: Record<string, string>; prompt?: boolean } = {}) {
  const names = Object.keys(mentions).sort((a, b) => b.length - a.length);
  function walk(parent: { children: RootContent[] }) {
    parent.children = parent.children.flatMap((node): RootContent[] => {
      if (node.type === "link" || node.type === "linkReference") return [node];
      if (node.type === "inlineCode" && fileReference(node.value, true)) {
        return [{ type: "link", url: encodeURI(node.value).replaceAll("#", "%23"), children: [node] }];
      }
      if (node.type === "text" && (prompt || names.length)) {
        const parts: PhrasingContent[] = [];
        let start = 0;
        for (let i = node.value.indexOf("@"); i >= 0; i = node.value.indexOf("@", i + 1)) {
          if (i && /[\w@]/.test(node.value[i - 1]!)) continue;
          const rest = node.value.slice(i + 1);
          const picked = names.find(name => rest.startsWith(name) && !/[\w/\\-]/.test(rest[name.length] ?? ""));
          const suffix = picked && /^(?::\d+(?::\d+)?|#L\d+)/i.exec(rest.slice(picked.length))?.[0];
          const name = picked ? picked + (suffix || "") : /^[^\s,;()[\]{}<>"\x60]+/.exec(rest)?.[0]?.replace(/[.!?]+$/, "");
          if (!name || (!picked && !fileReference(name, true))) continue;
          const path = picked ? mentions[picked]! + (suffix || "") : name;
          if (i > start) parts.push({ type: "text", value: node.value.slice(start, i) });
          start = i + name.length + 1;
          parts.push({ type: "link", url: encodeURI(path).replaceAll("#", "%23"),
            children: [{ type: "text", value: node.value.slice(i, start) }] });
          i = start - 1;
        }
        if (parts.length) return [...parts, { type: "text", value: node.value.slice(start) }];
      }
      if ("children" in node) walk(node);
      return [node];
    });
  }
  return (root: Root) => walk(root);
}
