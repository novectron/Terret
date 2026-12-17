import { useAction } from "../ui/use-action.ts";
import { useEffect, useRef, useState } from "react";
import { useConnection } from "../state/connection.ts";
import { Markdown } from "../transcript/Markdown.tsx";
import { Button, Sheet } from "../ui/primitives.tsx";
import { quoteLines } from "./composer-input.ts";
import { QuoteChip } from "./QuoteChip.tsx";

/** A side question, optionally about quoted reply text that rides above the field and is sent ahead of it. */
export function SideQuestionSheet({ sessionId, initial, quote: quoted, close }: { sessionId: string; initial: string; quote?: string; close(): void }) {
  const client = useConnection(s => s.client);
  const [question, setQuestion] = useState(initial);
  const [quote, setQuote] = useState(quoted);
  const [answer, setAnswer] = useState("");
  const { pending: busy, error, act: perform } = useAction();
  const started = useRef(false);
  const field = useRef<HTMLTextAreaElement>(null);

  async function ask(text: string) {
    if (!client || !text.trim()) return;
    await perform(async () => {
      setAnswer("");
      const full = quote ? quoteLines(quote) + "\n\n" + text : text;
      setAnswer(await client.request("session.sideQuestion", { sessionId, question: full }));
    });
  }

  useEffect(() => {
    if (initial && client && !started.current) { started.current = true; void ask(initial); }
    else if (!initial) field.current?.focus();
  }, [initial, client]);

  return <Sheet title="Side question" onClose={close}>
    <form onSubmit={e => { e.preventDefault(); if (!busy) void ask(question); }}>
      {quote && <div className="side-question-quote">
        <QuoteChip text={quote} arrow onRemove={() => { setQuote(undefined); field.current?.focus(); }} />
      </div>}
      <textarea ref={field} className="shell-field request-input" rows={3} aria-label="Side question" placeholder="Ask a quick question"
        value={question} maxLength={32_000} readOnly={busy} onChange={e => setQuestion(e.target.value)} />
      <div className="sheet-actions"><Button variant="filled" type="submit" disabled={busy || !client || !question.trim()}>Ask</Button></div>
    </form>
    {busy && <p className="sheet-text" role="status">Answering…</p>}
    {error && <p className="sheet-text sheet-error" role="alert">{error}</p>}
    {answer && <div className="sheet-text selectable" role="status"><Markdown text={answer} reply /></div>}
  </Sheet>;
}
