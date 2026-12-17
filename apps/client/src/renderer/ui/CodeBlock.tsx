import { Check, Copy, WrapText } from "lucide-react";
import { Fragment, memo, useEffect, useRef, useState, type CSSProperties } from "react";
import "./code.css";
import { useRequest } from "../state/use-request.ts";
import { IconButton } from "./primitives.tsx";
import { highlight, languageId, type Highlighted } from "./highlight.ts";

export function CopyButton({ text, label }: { text: string; label: string }) {
  const [status, setStatus] = useState("");
  useEffect(() => {
    if (!status) return;
    const timer = setTimeout(() => setStatus(""), 1500);
    return () => clearTimeout(timer);
  }, [status]);
  return <>
    <IconButton small icon={status === "Copied" ? Check : Copy} size={14} label={status || label}
    onClick={async () => {
      try { await navigator.clipboard.writeText(text); setStatus("Copied"); }
      catch { setStatus("Copy failed"); }
    }} />
    {status && <span role="status" className="copy-status">{status}</span>}
  </>;
}

export const TokenLine = memo(function TokenLine({ tokens }: { tokens: Highlighted["lines"][number] }) {
  return <>{tokens.map((token, index) => <span key={index} className="syntax-token" style={{
    "--light": token.htmlStyle?.["--shiki-light"], "--dark": token.htmlStyle?.["--shiki-dark"],
  } as CSSProperties}>{token.content}</span>)}</>;
});

function CodeText({ code, language }: { code: string; language: string }) {
  const lang = languageId(language);
  const [result, setResult] = useState<Highlighted>();
  const previous = useRef<Highlighted>(undefined);
  useRequest([code, lang], () => lang ? highlight(lang, code, previous.current) : undefined, value => {
    previous.current = value;
    setResult(value);
  }, () => setResult(undefined));
  const visible = result && result.lang === lang && code.startsWith(result.code) ? result : undefined;
  return <>{visible?.lines.map((tokens, i) => <Fragment key={i}>{i > 0 && "\n"}<TokenLine tokens={tokens} /></Fragment>)}{code.slice(visible?.code.length ?? 0)}</>;
}

export function CodeBlock({ code, language, wrapChoice, wrapByDefault = false, copy = true, copyLabel = "Copy code" }: {
  code: string; language: string; wrapChoice?: readonly [boolean, (wrap: boolean) => void]; wrapByDefault?: boolean;
  copy?: boolean; copyLabel?: string;
}) {
  const localWrap = useState(wrapByDefault);
  const [wrap, setWrap] = wrapChoice ?? localWrap;
  return <div className="code-block"><div className="code-actions">
    <IconButton small icon={WrapText} size={14} label="Wrap code" active={wrap} onClick={() => setWrap(!wrap)} />
    {copy && <CopyButton text={code} label={copyLabel} />}
  </div><pre data-wrap={wrap}><code><CodeText code={code} language={language} /></code></pre></div>;
}
