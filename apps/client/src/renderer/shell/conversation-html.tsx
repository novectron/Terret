import DOMPurify from "dompurify";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

/** Export the complete server snapshot, independent of the virtualized transcript. */
export function conversationHtml(markdown: string) {
  const rendered = renderToStaticMarkup(<ReactMarkdown skipHtml remarkPlugins={[remarkGfm]} components={{
    img: ({ alt }) => <span>[{alt || "Image"}]</span>,
    a: ({ children, href }) => /^https?:\/\//i.test(href ?? "") ? <a href={href} rel="noreferrer">{children}</a> : <>{children}</>,
    input: ({ checked }) => <span>{checked ? "☑" : "☐"}</span>,
  }}>{markdown}</ReactMarkdown>);
  const body = DOMPurify.sanitize(rendered, {
    ALLOWED_TAGS: ["p", "br", "hr", "a", "span", "strong", "em", "del", "blockquote", "ul", "ol", "li",
      "table", "thead", "tbody", "tr", "th", "td", "pre", "code", "h1", "h2", "h3", "h4", "h5", "h6"],
    ALLOWED_ATTR: ["href", "rel", "start"],
  });
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Terret conversation</title><style>
body{max-width:48rem;margin:3rem auto;padding:0 1.5rem;font:16px/1.6 system-ui;color:#222;overflow-wrap:anywhere}
h1,h2,h3{line-height:1.25;break-after:avoid}h2{font-size:1.15rem;border-top:1px solid #ddd;padding-top:1.5rem;margin-top:2rem}
pre,blockquote{padding:1rem;background:#f5f5f6;margin:1rem 0}pre{white-space:pre-wrap}code{font:0.9em/1.5 monospace}
table{border-collapse:collapse}td,th{border:1px solid #ccc;padding:.3rem .6rem}a{color:#1563ad}
@media print{body{font-size:11pt;margin:0;padding:0}a{color:inherit}tr{break-inside:avoid}}
</style></head><body>${body}</body></html>\n`;
}
