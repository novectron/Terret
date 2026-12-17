import { errorText } from "../../shared/error-text.ts";
import { dispatchShortcut, useShortcutOverrides } from "../state/shortcuts.ts";
import { hasSecretQuestion, type QuestionAnswers, type QuestionItem, type QuestionSpec } from "@terret/protocol";
import { useId, useState } from "react";
import { useConnection } from "../state/connection.ts";
import { Button } from "../ui/primitives.tsx";

type Draft = { choices: QuestionAnswers; other: Record<string, string> };

function readDraft(key?: string): Draft | undefined {
  const saved = key && sessionStorage.getItem(key);
  if (saved) {
    try {
      const draft = JSON.parse(saved) as Draft;
      if (draft?.choices && draft.other) return draft;
    } catch { /* An incomplete window draft can be replaced. */ }
  }
}

function draftFromAnswers(questions: QuestionSpec[], answers?: QuestionAnswers): Draft {
  const draft: Draft = { choices: {}, other: {} };
  questions.forEach((question, index) => {
    const values = answers?.[question.id];
    if (!values) return;
    const options = new Set(question.options.map(o => o.label));
    draft.choices[index] = values.filter(value => options.has(value));
    draft.other[index] = values.filter(value => !options.has(value)).join("\n");
  });
  return draft;
}

export function QuestionForm({ questions, busy, onSubmit, onSkip, draftKey: key, readOnly, submitted, titleId }: {
  questions: QuestionSpec[]; busy: boolean; onSubmit: (answers: QuestionAnswers) => void; onSkip?: () => void;
  titleId?: string; draftKey?: string; readOnly?: boolean; submitted?: QuestionAnswers;
}) {
  const groupId = useId();
  const overrides = useShortcutOverrides();
  // A secret answer lives only in this form until it goes to the waiting CLI request.
  const draftKey = hasSecretQuestion(questions) ? undefined : key;
  const [edits, setDraft] = useState(() => readDraft(draftKey));
  const draft = edits ?? draftFromAnswers(questions, submitted);
  const change = (next: Draft) => {
    setDraft(next);
    if (draftKey) sessionStorage.setItem(draftKey, JSON.stringify(next));
  };
  // Native message questions have positions; the matching RPC supplies its own answer keys.
  function values(index: number, trim: boolean) {
    const other = trim ? draft.other[index]?.trim() : draft.other[index];
    return [...(draft.choices[index] ?? []), ...(other ? [other] : [])];
  }
  const answers = Object.fromEntries(questions.map((q, index) => [q.id, values(index, true)]));
  const complete = questions.every(q => answers[q.id]!.length);
  const toggle = (index: number, label: string, multiSelect: boolean) => {
    const picked = draft.choices[index] ?? [];
    const next = multiSelect && picked.includes(label) ? picked.filter(value => value !== label)
      : multiSelect ? [...picked, label] : [label];
    const choices = { ...draft.choices, [index]: next };
    if (multiSelect) change({ choices, other: draft.other });
    else {
      const { [index]: _other, ...remaining } = draft.other;
      change({ choices, other: remaining });
    }
  };
  return <form onSubmit={e => { e.preventDefault(); if (complete && !busy && !readOnly) onSubmit(answers); }}>
    {questions.map((q, index) => <fieldset key={q.id} className="question">
      <legend className="request-title" id={index === 0 ? titleId : undefined}>{q.question}</legend>
      {q.header && <div className="question-header">{q.header}</div>}
      {readOnly ? (submitted?.[q.id] ?? values(index, false)).map((value, i) =>
        q.secret ? <p key={i}>Hidden</p>
          : <p className="selectable" key={i}>{value}</p>
      ) : <>
        <div className="question-options">{q.options.map(o => {
          const on = draft.choices[index]?.includes(o.label) ?? false;
          return <label key={o.label} className="question-option">
            <input type={q.multiSelect ? "checkbox" : "radio"} name={groupId + index} disabled={busy}
              checked={on} onChange={() => toggle(index, o.label, q.multiSelect)} />
            <span><span className="question-option-label">{o.label}</span>
              {o.description && <span className="question-option-desc">{o.description}</span>}</span>
          </label>;
        })}</div>
        {(q.allowOther || !q.options.length) && <div className="question-other">
          {q.options.length > 0 && !q.multiSelect && <label>
            <input type="radio" name={groupId + index} disabled={busy}
              checked={!draft.choices[index]?.length && index in draft.other}
              onChange={() => change({ choices: { ...draft.choices, [index]: [] }, other: { ...draft.other, [index]: "" } })} /> Other
          </label>}
          <input className="request-input" aria-label={q.options.length ? "Other answer for " + q.question : q.question}
          type={q.secret ? "password" : "text"} placeholder={q.options.length ? "Other…" : "Your answer"}
          disabled={busy} value={draft.other[index] ?? ""} onChange={e => change({
            choices: q.multiSelect ? draft.choices : { ...draft.choices, [index]: [] },
            other: { ...draft.other, [index]: e.target.value },
          })}
          onKeyDown={e => {
            dispatchShortcut(e.nativeEvent, overrides, { answer: () => { if (complete && !busy) onSubmit(answers); } });
            // Prevent the browser from implicitly clicking the submit button after rebinding.
            if (e.key === "Enter" && !e.nativeEvent.isComposing) e.preventDefault();
          }} /></div>}
      </>}
    </fieldset>)}
    {!readOnly && <div className="request-actions">
      {onSkip && <Button type="button" variant="plain" disabled={busy} onClick={onSkip}>Skip</Button>}
      <Button type="submit" variant="filled" disabled={busy || !complete}>Submit</Button>
    </div>}
  </form>;
}

export function TranscriptQuestion({ item, sessionId, activeTurnId, unavailable }: {
  item: QuestionItem; sessionId?: string; activeTurnId: string | null; unavailable?: boolean;
}) {
  const client = useConnection(s => s.client);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const hint = item.delivery === "closed" ? "Closed. " + (item.detail ?? "This session cannot receive the answer.")
    : item.delivery === "answered" ? "Answer delivered."
    : item.delivery === "queued" ? "Answer queued for a later turn."
    : item.delivery === "sending" ? "Sending answer…"
    : unavailable ? "This session cannot receive the answer."
    : item.turnId === activeTurnId ? "Your answer goes to this running turn."
    : activeTurnId ? "Your answer will wait in the queue for a later turn." : "Your answer will start the next turn.";
  const errorMessage = error || (item.delivery === "open" && item.detail);
  async function submit(answers: QuestionAnswers) {
    if (!client || !sessionId || unavailable || sending) return;
    setError("");
    setSending(true);
    try {
      await client.request("session.answerQuestion", { sessionId, itemId: item.id, answers });
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSending(false);
    }
  }
  return <div className="item-card">
    <div className="request-reason" role="status">{hint}</div>
    <QuestionForm questions={item.questions} submitted={item.answers} readOnly={!sessionId || unavailable || item.delivery !== "open"}
      draftKey={sessionId && JSON.stringify(["question", sessionId, item.id])} busy={sending || !client} onSubmit={submit} />
    {errorMessage && <p role="alert">{errorMessage}</p>}
  </div>;
}
