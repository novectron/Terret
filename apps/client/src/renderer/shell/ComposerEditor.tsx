import { binding, checkAttachmentSize, type CommandOption, type SessionAvailability } from "@terret/protocol";
import { useEffect, useEffectEvent, useId, type RefObject } from "react";
import { errorText } from "../../shared/error-text.ts";
import { updateActivity } from "../state/composer-drafts.ts";
import { useShortcutOverrides } from "../state/shortcuts.ts";
import { commandPrefix, editDraftText, selectCommand, type ComposerDraft } from "./composer-input.ts";
import { initialVim } from "./composer-vim.ts";
import { useComposerKeys, useComposerVim } from "./use-composer-keys.ts";
import { useKeyedState } from "./use-keyed-state.ts";
import { useMentionSearch } from "./use-mention-search.ts";
import { PromptHistorySheet } from "./PromptHistorySheet.tsx";
import type { usePromptHistory } from "./use-prompt-history.ts";
import type { SubmitMode } from "./composer-submit.ts";

export function ComposerEditor({ draftId, content, changeContent, setError, input, cwd, team, vimEnabled, prompts,
  query, commandOptions, shellMode, shellRunning, working, canSteer, canInterrupt,
  showSideQuestion, submit, onStop, frame, fileInput, attachmentTypes,
}: {
  draftId: string; content: ComposerDraft; changeContent(update: (draft: ComposerDraft) => ComposerDraft): void;
  setError(message: string | null): void; input: RefObject<HTMLTextAreaElement | null>; cwd: string | null;
  team: boolean; vimEnabled: boolean; prompts: ReturnType<typeof usePromptHistory>;
  query?: string; commandOptions: CommandOption[]; shellMode: boolean; shellRunning: boolean;
  working: boolean; canSteer: boolean; canInterrupt: boolean;
  showSideQuestion?: () => void; submit(mode: SubmitMode): Promise<void>; onStop?(): void;
  frame: RefObject<HTMLDivElement | null>; fileInput: RefObject<HTMLInputElement | null>;
  attachmentTypes?: SessionAvailability["attachmentTypes"];
}) {
  const { text } = content;
  const setText = (value: string) => changeContent(d => editDraftText(d, value));
  const { vim, vimMode, setVim } = useComposerVim(draftId, vimEnabled);
  const vimLabel = useId();
  const listId = useId();
  const overrides = useShortcutOverrides();
  const optionId = (key: string) => listId + "-" + encodeURIComponent(key);
  const slashQuery = vimMode === "Insert" ? query : undefined;
  const [dismissed, dismissCommands] = useKeyedState(text, false);
  const commands = slashQuery === undefined || dismissed ? [] : commandOptions
    .filter(c => c.name.toLowerCase().includes(slashQuery.toLowerCase())).slice(0, 8);
  const [slashIndex, setSlashIndex] = useKeyedState(slashQuery, 0);
  const { files: fileMatches, index: mentionIndex, select: setMentionIndex, close: closeMentions } =
    useMentionSearch(draftId, cwd, text, !shellMode && vimMode === "Insert" && (!attachmentTypes || attachmentTypes.includes("file")));
  const pickFile = (f: { path: string; relative: string }) => {
    changeContent(d => ({ ...d, text: d.text.replace(/@([^\s@]*)$/, `@${f.relative} `), mentions: { ...d.mentions, [f.relative]: f.path } }));
    closeMentions();
    input.current?.focus();
  };

  const addFiles = async (files: File[]) => {
    updateActivity(draftId, current => ({ ...current, reading: current.reading + 1 }));
    setError(null);
    const errors: string[] = [];
    for (const file of files) {
      try {
        checkAttachmentSize(file.name, file.size);
        if (attachmentTypes && !attachmentTypes.some(type => type === "image" ? file.type.startsWith("image/") : type === file.type))
          throw new Error("This agent can’t read " + file.name + ".");
        const part = await window.terret.saveAttachment(new Uint8Array(await file.arrayBuffer()), file.name, file.type);
        changeContent(d => ({ ...d, attachments: [...d.attachments, { id: crypto.randomUUID(), part }] }));
      } catch (err) {
        errors.push(errorText(err));
      }
    }
    if (errors.length) setError(errors.join(" "));
    updateActivity(draftId, current => ({ ...current, reading: current.reading - 1 }));
  };

  const dropFiles = useEffectEvent((files: File[]) => { void addFiles(files); });
  useEffect(() => {
    const area = frame.current;
    if (!area) return;
    const dragOver = (event: DragEvent) => {
      if (event.dataTransfer?.types.includes("Files")) event.preventDefault();
    };
    const drop = (event: DragEvent) => {
      const files = event.dataTransfer?.files;
      if (!files?.length) return;
      event.preventDefault();
      dropFiles([...files]);
    };
    area.addEventListener("dragover", dragOver);
    area.addEventListener("drop", drop);
    return () => {
      area.removeEventListener("dragover", dragOver);
      area.removeEventListener("drop", drop);
    };
  }, [frame]);

  const pickCommand = (c: CommandOption) => {
    changeContent(d => selectCommand(d, c, cwd));
    input.current?.focus();
  };
  const files = fileMatches.length > 0;
  const rows = files ? fileMatches.map(file => ({
    id: optionId(file.path), label: file.relative.split("/").pop(), description: file.relative, pick: () => pickFile(file),
    hint: undefined, kind: undefined, title: undefined,
  })) : commands.map(command => ({
    id: optionId(command.path ?? command.name), label: "/" + command.name, description: command.description,
    hint: command.argumentHint, kind: command.kind === "command" ? undefined : command.kind, title: command.path,
    pick: () => pickCommand(command),
  }));
  const index = files ? mentionIndex : Math.min(slashIndex, rows.length - 1);
  const suggestion = rows.length ? { count: rows.length, index, select: files ? setMentionIndex : setSlashIndex,
    close: files ? closeMentions : () => dismissCommands(true), pick: (index: number) => rows[index]?.pick(),
    acceptEnter: files || index > 0 || commands[index]?.name.toLowerCase() !== slashQuery?.toLowerCase(),
  } : undefined;
  const onKeyDown = useComposerKeys({ vimEnabled, vim, vimMode, setVim, text, team, showSideQuestion, prompts, setText,
    suggestion, submit, canSteer, canInterrupt, working, shellRunning, onStop });
  return (
    <>
      {suggestion && <div id={listId} className={files ? "slash-menu" : "slash-menu command-list"} role="listbox" aria-label={files ? "Files" : "Commands"}>
        {rows.map((row, i) => <button key={row.id} id={row.id} type="button" role="option" tabIndex={-1} title={row.title}
          aria-selected={i === index} className={"menu-item" + (i === index ? " is-active" : "")}
          onMouseEnter={() => suggestion.select(i)} onMouseDown={e => e.preventDefault()} onClick={row.pick}>
          <span className="menu-text">
            <span className={files ? "menu-label mono" : "menu-label"}>{row.label} {row.hint && <span className="slash-hint">{row.hint}</span>}</span>
            {row.description && <span className={files ? "menu-description mono" : "menu-description"}>{row.description}</span>}
          </span>
          {row.kind && <span className="slash-kind">{row.kind}</span>}
        </button>)}
      </div>}
      <textarea
        ref={input}
        data-prompt-history-keys={team ? undefined : ""}
        className="composer-input selectable"
        placeholder={content.plan?.planAction === "revise" ? "What should change in this plan?" : working && !canSteer ? "Queue a message" : working ? `Queue a message, or ${binding("steer", overrides)} to send it now` : "Ask anything. / for commands, @ for files"}
        rows={1}
        value={text}
        onChange={(e) => {
          if (!team) prompts.edited(e.target.value);
          setText(e.target.value);
        }}
        aria-label="Message"
        aria-controls={suggestion ? listId : undefined}
        aria-activedescendant={rows[index]?.id}
        aria-describedby={vimEnabled ? vimLabel : undefined}
        onPointerDown={vim.mark ? () => setVim({ ...initialVim, mode: "Normal", register: vim.register }) : undefined}
        onBlur={vim.mark ? () => setVim({ ...initialVim, mode: "Normal", register: vim.register }) : undefined}
        onPaste={(e) => {
          const files = [...e.clipboardData.files];
          if (files.length) {
            e.preventDefault();
            void addFiles(files);
            return;
          }
          const pasted = e.clipboardData.getData("text");
          const { selectionStart: from, selectionEnd: to } = e.currentTarget;
          if (text.slice(0, from).trim() || !commandPrefix(pasted)) return;
          e.preventDefault();
          changeContent(d => editDraftText(d, d.text.slice(0, from) + pasted + d.text.slice(to), "literal"));
          requestAnimationFrame(() => input.current?.setSelectionRange(from + pasted.length, from + pasted.length));
        }}
        onKeyDown={onKeyDown}
      />
      {vimEnabled && <div id={vimLabel} className="composer-vim-mode" role="status"
        title={vimMode === "Normal" ? "i for Insert mode" : "Esc for Normal mode"}>{vimMode} mode</div>}
      <input
        ref={fileInput}
        type="file"
        accept={attachmentTypes?.filter(type => type !== "file").map(type => type === "image" ? "image/*" : type).join(",")}
        multiple
        hidden
        onChange={(e) => {
          void addFiles([...(e.target.files ?? [])]);
          e.target.value = "";
        }}
      />
      {prompts.open && !team && <PromptHistorySheet entries={prompts.entries} error={prompts.error} retry={prompts.refresh}
        onClose={prompts.close} onPick={prompt => {
          prompts.pick(prompt);
          prompts.close();
          requestAnimationFrame(() => input.current?.focus());
        }} />}
    </>
  );
}
