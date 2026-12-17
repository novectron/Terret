import { useBlockChoice } from "./use-block-choice.ts";
import { createContext, memo, useContext } from "react";
import { fileReference, fileUrlTransform, remarkFileLinks } from "./file-links.ts";
import { useTranscriptActions } from "./actions.ts";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeKatex from "rehype-katex";
import { ExternalLink } from "../ui/ExternalLink.tsx";
import { CodeBlock } from "../ui/CodeBlock.tsx";
import { MermaidBlock } from "./MermaidBlock.tsx";
import { remarkReplyMath } from "./markdown-math.ts";
import { closedMermaidFence } from "./mermaid-source.ts";
import { markdownBlocks, useRevealedText } from "./streaming.ts";
import "katex/dist/katex.min.css";

const BlockContext = createContext<{ key?: string; source: string; reply: boolean; streaming: boolean }>({ source: "", reply: false, streaming: false });
const components: Components = {
  a: function Link({ href, children }) {
    const { openFile } = useTranscriptActions();
    if (!href) return <>{children}</>;
    if (/^https?:\/\//i.test(href)) return <ExternalLink href={href}>{children}</ExternalLink>;
    if (href.startsWith("#")) return <a href={href}>{children}</a>;
    const target = fileReference(href);
    return target && openFile ? <button type="button" className="link-button" onClick={() => openFile(target.path, target.line)}>{children}</button> : <>{children}</>;
  },
  pre: ({ node, children }) => {
    const block = useContext(BlockContext);
    const code = node?.children[0];
    const memoryKey = block.key === undefined ? undefined : block.key + ":" + node?.position?.start.offset;
    const wrap = useBlockChoice("wrap", memoryKey);
    if (code?.type !== "element" || code.tagName !== "code") return <pre>{children}</pre>;
    const value = code.children.map(child => child.type === "text" ? child.value : "").join("").replace(/\n$/, "");
    const language = /language-([^\s,]+)/.exec(String(code.properties.className ?? ""))?.[1] ?? String(code.properties["data-code-language"] ?? "");
    if (block.reply && language.toLowerCase() === "mermaid" &&
      (!block.streaming || closedMermaidFence(block.source, value, node?.position))) {
      return <MermaidBlock source={value} memoryKey={memoryKey} />;
    }
    return <CodeBlock wrapChoice={wrap} code={value} language={language} />;
  },
};
const Block = memo(function Block({ text, blockKey, mentions, prompt, reply, streaming }: {
  text: string; blockKey?: string; prompt?: boolean; mentions?: Record<string, string>; reply: boolean; streaming: boolean;
}) {
  return <BlockContext.Provider value={{ key: blockKey, source: text, reply, streaming }}>
    <ReactMarkdown urlTransform={fileUrlTransform} components={components}
      remarkPlugins={[remarkGfm, ...(reply ? [remarkReplyMath] : []), [remarkFileLinks, { mentions, prompt }]]}
      rehypePlugins={reply ? [[rehypeKatex, { trust: false, maxSize: 20, maxExpand: 500, output: "htmlAndMathml" }]] : undefined}>{text}</ReactMarkdown>
  </BlockContext.Provider>;
});

export const Markdown = memo(function Markdown({ text, replyId, itemId = replyId, reply = !!replyId, streaming = false, mentions, prompt, part = "" }: {
  text: string; prompt?: boolean; mentions?: Record<string, string>; part?: string; replyId?: string; itemId?: string; reply?: boolean; streaming?: boolean;
}) {
  const revealed = useRevealedText(text, streaming ? replyId : undefined);
  const blocks = replyId ? markdownBlocks(revealed, reply) : [revealed];
  return <div className="markdown selectable">
    {blocks.map((source, i) => <Block key={i} blockKey={itemId === undefined ? undefined : JSON.stringify([itemId, part, i])} text={source}
      mentions={mentions} prompt={prompt} reply={reply} streaming={streaming && i === blocks.length - 1} />)}
  </div>;
});
