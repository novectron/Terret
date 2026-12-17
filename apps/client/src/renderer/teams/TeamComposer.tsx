import { useAction } from "../ui/use-action.ts";
import { dispatchShortcut, useShortcutOverrides } from "../state/shortcuts.ts";
import type { TeamDetail, TeamThread } from "@terret/protocol";
import { ArrowUp, AtSign, CornerUpLeft, X } from "lucide-react";
import { useState, type RefObject } from "react";
import { useConnection } from "../state/connection.ts";
import { IconButton } from "../ui/primitives.tsx";
import { insertMention, mentionChoices } from "./mentions.ts";
import { threadName } from "./TeamBits.tsx";

export function TeamComposer({ team, thread, draft, change, replyRef, reply, input }: {
  team: TeamDetail; thread: TeamThread; draft: string; change(text: string): void;
  input: RefObject<HTMLTextAreaElement | null>;
  replyRef: string | null; reply(ref: string | null): void;
}) {
  const overrides = useShortcutOverrides();
  const client = useConnection(s => s.client)!;
  const { pending: busy, error, act: run } = useAction();
  const [caret, setCaret] = useState(0);
  const [active, setActive] = useState(0);
  const [show, setShow] = useState(false);
  const names = team.members.map(m => m.displayName);
  const match = show ? mentionChoices(draft, caret, names) : null;
  const index = Math.min(active, (match?.choices.length ?? 1) - 1);
  const pick = (name: string) => {
    if (!match) return;
    const next = insertMention(draft, match.start, caret, name);
    change(next.text);
    setShow(false);
    input.current?.focus();
    requestAnimationFrame(() => input.current?.setSelectionRange(next.caret, next.caret));
  };
  const send = () => {
    if (!draft.trim() || busy) return;
    void run(async () => {
      await client.request("team.post", { teamId: team.id, thread: thread.name, text: draft.trim(), refs: replyRef ? [replyRef] : undefined });
      change("");
      reply(null);
      setShow(false);
      requestAnimationFrame(() => input.current?.focus());
    });
  };
  return <div className="content-composer thread-compose">
    {error && <p className="sheet-error" role="alert">{error}</p>}
    <div className="composer-box">
      {match && <div className="slash-menu" role="listbox" id="team-mentions" aria-label="Mention an agent">
        {match.choices.map((name, i) => <button type="button" key={name} className={"menu-item" + (i === index ? " is-active" : "")}
          role="option" id={"mention-" + i} aria-selected={i === index} onMouseDown={e => e.preventDefault()} onClick={() => pick(name)}>
          <AtSign size={13} />{name}{name !== "everyone" && !team.members.some(m => m.displayName === name && thread.members.includes(m.sessionId)) && <span className="team-meta">Outside this thread</span>}
        </button>)}
      </div>}
      {replyRef && <div className="thread-replying"><CornerUpLeft size={12} /> Reply to {replyRef}
        <IconButton icon={X} label="Cancel reply" size={12} onClick={() => reply(null)} /></div>}
      <textarea ref={input} className="composer-input" rows={1} aria-label="Post as you" aria-autocomplete="list"
        aria-controls={match ? "team-mentions" : undefined} aria-activedescendant={match ? "mention-" + index : undefined}
        placeholder={"Message #" + threadName(thread, team)} value={draft} readOnly={busy}
        onSelect={e => setCaret(e.currentTarget.selectionStart)} onBlur={() => setShow(false)}
        onChange={e => { change(e.target.value); setCaret(e.target.selectionStart); setShow(true); setActive(0); }}
        onKeyDown={e => {
          if (e.nativeEvent.isComposing) return;
          if (match && ["ArrowDown", "ArrowUp", "Tab", "Enter", "Escape"].includes(e.key) && !e.shiftKey) {
            e.preventDefault();
            if (e.key === "Escape") setShow(false);
            else if (e.key === "ArrowDown" || e.key === "ArrowUp") setActive((index + (e.key === "ArrowDown" ? 1 : -1) + match.choices.length) % match.choices.length);
            else pick(match.choices[index]!);
          } else dispatchShortcut(e.nativeEvent, overrides, { send, steer: send });
        }} />
      <div className="composer-controls">
        <IconButton icon={AtSign} size={15} label="Mention an agent" disabled={busy} onClick={() => {
          const at = input.current?.selectionStart ?? draft.length;
          const prefix = draft.slice(0, at);
          const tag = prefix && !/\s$/.test(prefix) ? " @" : "@";
          change(prefix + tag + draft.slice(at));
          setCaret(at + tag.length); setActive(0); setShow(true);
          input.current?.focus();
          requestAnimationFrame(() => input.current?.setSelectionRange(at + tag.length, at + tag.length));
        }} />
        <span className="team-meta">@mention an agent to ask for a reply.</span>
        <span className="composer-spacer" />
        <IconButton variant="filled" round label="Post message" title="Post message" disabled={busy || !draft.trim()} onClick={send}><ArrowUp size={17} /></IconButton>
      </div>
    </div>
  </div>;
}
