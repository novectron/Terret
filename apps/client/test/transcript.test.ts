import { buildRows } from "../src/renderer/transcript/model.ts";
import { turnBoundaries } from "../src/renderer/transcript/actions.ts";
import { harnessInfo } from "./harness-fixture.ts";
import { useWorkspace } from "../src/renderer/state/workspace.ts";
import { formatItem, teamClosing } from "@terret/acf-agent";
import { emptyView, Item, type CompactionItem, type QuestionItem, type UserInput } from "@terret/protocol";
import React, { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi, onTestFinished } from "vitest";
import { memberChatView } from "../src/renderer/transcript/member-chat.ts";
import { hasPromptEcho } from "../src/renderer/transcript/Transcript.tsx";
import { ItemView } from "../src/renderer/transcript/ItemView.tsx";
import { formatCompaction } from "../src/renderer/transcript/Compaction.tsx";
import { RowView } from "../src/renderer/transcript/Rows.tsx";
import { TranscriptQuestion } from "../src/renderer/transcript/QuestionForm.tsx";

const message = { kind: "message", sender: "Mira", fromUser: false, thread: "general", number: 42, body: "First line\n\nSecond line", needsReply: true } as const;
const note = formatItem(message);
const notice = formatItem({ kind: "notice", text: "Review is ready." });
const text = (value: string) => ({ type: "text" as const, text: value });
type UserMessage = Extract<Item, { kind: "user_message" }>;

it("keeps raw-only reasoning expandable and shows unfinished Claude input in the collapsed tool row", () => {
  const base = { id: "live", turnId: "turn", status: "in_progress" };
  const renderRow = (fields: object) => renderToStaticMarkup(createElement(ItemView, { item: Item.parse({ ...base, ...fields }) }));
  const reasoning = renderRow({ kind: "reasoning", text: "", rawContent: ["Still thinking"] });
  expect(reasoning).toContain('aria-expanded="false"');
  expect(reasoning).not.toContain("disabled");
  const tool = { kind: "tool", name: "Bash", tool: "shell", title: "Bash" };
  expect(renderRow({ ...tool, partialInput: '{"command":"git diff' })).toContain("git diff");
  expect(renderRow({ ...tool, title: "git status", input: { command: "git status" } })).toContain(">git status</span>");
});

it("explains the answer route and restores the window's unsent draft for copying after withdrawal", () => {
  const item: QuestionItem = { kind: "question", id: "q", turnId: "t", status: "completed", startedAt: null, completedAt: null,
    delivery: "open", questions: [{ header: "", question: "Which one?", id: "db", allowOther: true, multiSelect: false, secret: false, options: [] }] };
  const getItem = vi.fn<Storage["getItem"]>(() => JSON.stringify({ other: { "0": "My draft" }, choices: {} }));
  vi.stubGlobal("sessionStorage", { getItem });
  const render = (activeTurnId: string | null, fields: Partial<QuestionItem> = {}) =>
    renderToStaticMarkup(createElement(TranscriptQuestion, { item: { ...item, ...fields }, sessionId: "s", activeTurnId }));
  try {
    expect(render("t")).toContain("Your answer goes to this running turn.");
    expect(render("other")).toContain("wait in the queue");
    expect(render(null)).toContain("start the next turn");
    expect(render(null)).toContain('value="My draft"');
    const closed = render(null, { delivery: "closed", detail: "Codex withdrew this question." });
    expect(closed).toContain("Closed. Codex withdrew this question.");
    expect(closed).toContain('class="selectable">My draft</p>');
    expect(closed).not.toContain("Submit");
    expect(getItem).toHaveBeenCalledWith(JSON.stringify(["question", "s", "q"]));
    const retry = { detail: "Sign in to Codex", answers: { db: ["SQLite"] } };
    expect(render(null, retry)).toContain('value="My draft"');
    getItem.mockReturnValue(null);
    const reopened = render(null, retry);
    expect(reopened).toContain("Sign in to Codex");
    expect(reopened).toContain('value="SQLite"');
    expect(reopened).toContain("Submit");
  } finally {
    vi.unstubAllGlobals();
  }
});

function render(input: UserInput, attribution: Pick<UserMessage, "origin" | "sender"> = {}) {
  return renderToStaticMarkup(createElement(ItemView, { item: { id: "item", turnId: "turn", kind: "user_message",
    startedAt: 1, completedAt: 1, status: "completed", input, ...attribution } }));
}

it("renders Markdown in user bubbles for both harnesses and keeps raw HTML visible as text", () => {
  const input = [text("# Review\n> Check this\n\n- First\n- Second\n\n```text\nexample\n```\n\n[Guide](https://example.com) <b>Literal</b>")];
  for (const harness of ["claude", "codex"]) {
    const item = Item.parse({ id: "prompt", turnId: "turn", kind: "user_message", status: "completed", input });
    const html = renderToStaticMarkup(createElement(ItemView, { item, harness }));
    expect(html).toContain("<h1>Review</h1>");
    expect(html).toContain("<blockquote>");
    expect(html).toContain("<li>First</li>");
    expect(html).toContain('<pre data-wrap="false"><code>example</code>');
    expect(html).toContain('<a href="https://example.com" target="_blank" rel="noopener noreferrer">Guide</a>');
    expect(html).toContain("&lt;b&gt;Literal&lt;/b&gt;");
  }
});

it("preserves escaped markers and Markdown lists in a prompt", () => {
  const html = render([text(String.raw`Review&#x20;this:
1\. Keep this number literal
\- Keep this dash literal

1. First step
   - Supporting detail`)]);
  expect(html).toContain("Review this:");
  expect(html).toContain("1. Keep this number literal");
  expect(html).toContain("- Keep this dash literal");
  expect(html).toContain("<ol>");
  expect(html).toContain("<ul>");
  expect(html).not.toMatch(/x20;|\\[.-]/);
});

describe("transcript deliveries", () => {
  it("hides only trusted plumbing and a confirmed team closing, including on earlier pages", () => {
    const context = formatItem({ kind: "context", text: "Team kickoff in #general.\nCurrent Goal: example" });
    const view = emptyView({ model: null, effort: null, mode: "ask", planMode: false });
    const row = (id: string, turnId: string, fields: object) => Item.parse({ id, turnId, status: "completed", ...fields });
    view.items = [
      row("a", "team", { kind: "user_message", origin: "fabric", input: [text(context)] }),
      row("b", "team", { kind: "assistant_message", text: teamClosing, teamReply: true }),
      row("late", "followup", { kind: "assistant_message", text: teamClosing }),
      row("c", "mixed", { kind: "user_message", origin: "fabric", input: [text(context + note)] }),
      row("d", "mixed", { kind: "assistant_message", text: "Which folder did you mean?", teamReply: true }),
      row("e", "mixed", { kind: "user_message", origin: "you", input: [text(context)] }),
      row("f", "mixed", { kind: "assistant_message", text: "Your private answer" }),
      row("private", "other", { kind: "assistant_message", text: "The file could not be opened. Please upload it again.", teamReply: true }),
      row("g", "fast", { kind: "assistant_message", text: teamClosing }),
      row("imported", "solo", { kind: "user_message", input: [text(context)] }),
    ];
    const completed = { outcome: "completed", durationMs: 1 } as const;
    view.turnCompletions = { team: { ...completed, kind: "fabric" }, mixed: { ...completed, kind: "fabric" },
      followup: { ...completed, kind: "other" }, other: { ...completed, kind: "other" } };
    view.activeTurnId = "fast";
    view.activeTurnKind = "fabric";
    const visible = memberChatView(view).items;
    expect(visible.map(i => i.id)).toEqual(["late", "c", "d", "e", "f", "private", "g", "imported"]);
    const olderPage = { ...view, items: [view.items[1]!, view.items.at(-1)!] };
    expect(memberChatView(olderPage).items).toEqual([view.items.at(-1)]);
    expect(visible[1]).toMatchObject({ input: [text(note)] });
    expect(visible[3]).toMatchObject({ input: [text(context)] });
    expect(render([text(context), text(note)], { origin: "fabric" })).not.toMatch(/Team kickoff|Current Goal/);
  });

  it("renders document chips using stored metadata alone", () => {
    expect(render([{ type: "file", path: ".terret-attachments/hash.pdf", name: "Original.pdf" }])).toContain("@Original.pdf");
    const html = render([{ type: "document", path: "unavailable.pdf", name: "Quarterly report.pdf",
      mediaType: "application/pdf", size: 3072, pages: 3 }]);
    expect(html).toContain("Quarterly report.pdf · PDF · 3 KiB · 3 pages");
  });

  it("keeps private messages, ordinary imports and their attachments in the user bubble", () => {
    for (const markup of [
      render([text(note)], { origin: "you" }), render([text("hello")]),
      render([text(note), text("ordinary text")]), render([text(note), { type: "file", path: "docs/notes.md" }]),
    ]) {
      expect(markup).toContain("user-bubble");
      expect(markup).not.toContain("fabric-card");
    }
  });

  it("uses the stored sender, collapses the body, and displays the note metadata", () => {
    const html = render([text(note)], { origin: "agent", sender: "Theo" });
    for (const label of ["Theo", "#general", "#42", "needs reply", 'aria-expanded="false"']) expect(html).toContain(label);
    expect(html).not.toMatch(/Mira|First line|user-bubble/);
  });

  it("renders each block in order for deliveries with stored provenance", () => {
    for (const html of [render([text(note), text(notice), text(note)], { origin: "fabric" }), render([text(note + notice + note)], { origin: "fabric" })]) {
      expect(html.match(/class="fabric-(card|notice)"/g)).toEqual(['class="fabric-card"', 'class="fabric-notice"', 'class="fabric-card"']);
      expect(html).toContain("Review is ready.");
    }
  });

  it("keeps a claimed user name visibly unverified, including a literal claim of You", () => {
    for (const [sender, label] of [["User", "User"], ["You", "“You”"]] as const) {
      const html = render([text(formatItem({ ...message, sender, fromUser: true }))], { origin: "fabric" });
      expect(html).toContain(`<strong>${label}</strong>`);
      expect(html).toContain("unverified");
      expect(html).not.toMatch(/user-bubble|<strong>You<\/strong>/);
    }
  });
});

describe("compaction rows", () => {
  const render = (fields: Partial<CompactionItem> = {}, harness?: string) => renderToStaticMarkup(createElement(ItemView, {
    item: Item.parse({ kind: "compaction", id: "boundary", turnId: null, status: "completed", ...fields }), harness,
  }));

  it("labels only the counts that were reported, including zero", () => {
    const status = "completed" as const;
    expect(formatCompaction({ status })).toBe("Compacted");
    expect(formatCompaction({ status, tokensBefore: 182_000, tokensAfter: 24_000 })).toBe("Compacted: 182k → 24k tokens");
    expect(formatCompaction({ status, tokensBefore: 12_500 })).toBe("Compacted: 12.5k tokens before");
    expect(formatCompaction({ status, tokensAfter: 0 })).toBe("Compacted to 0 tokens");
  });

  it("announces only a running compaction", () => {
    expect(render()).toContain(">Compacted</span>");
    for (const status of ["completed", "failed", "declined", "interrupted"] as const) {
      const settled = render({ status });
      expect(settled).not.toContain('role="status"');
      expect(settled).not.toContain("spinner");
    }
    const running = render({ status: "in_progress", contextWindow: 200_000 });
    expect(running).toContain('role="status"');
    expect(running).toContain("spinner-sm");
    expect(running).toContain("Compacting conversation…");
    expect(running).not.toContain("title=");
    expect(render({ status: "failed", error: "History too short" })).toContain(">Compaction failed: History too short</span>");
    expect(formatCompaction({ status: "failed" })).toBe("Compaction failed");
    expect(formatCompaction({ status: "interrupted" })).toBe("Compaction interrupted");
  });

  it("shows the rewind limit in the label for completed and running Claude compactions", () => {
    const workspace = useWorkspace.getState();
    const snapshot = vi.spyOn(React, "useSyncExternalStore").mockImplementation((_subscribe, read) => read());
    useWorkspace.setState({ harnesses: Object.values(harnessInfo) });
    onTestFinished(() => { useWorkspace.setState(workspace, true); snapshot.mockRestore(); });
    const note = " · Earlier turns can&#x27;t be rewound or forked";
    expect(render({}, "claude")).toContain(`>Compacted${note}</span>`);
    const counts = { status: "completed", tokensBefore: 182_000, tokensAfter: 24_000, trigger: "manual" } as const;
    const completed = render(counts, "claude");
    expect(completed).not.toContain('role="status"');
    expect(completed).toContain(`>Compacted: 182k → 24k tokens${note}</span>`);
    expect(completed).not.toContain("title=");
    expect(render(counts, "codex")).toContain(">Compacted: 182k → 24k tokens</span>");
    expect(render({ status: "in_progress" }, "claude")).toContain(note);
    for (const status of ["failed", "declined", "interrupted"] as const) {
      expect(render({ status }, "claude")).not.toContain(note);
    }
  });
});

it("keeps an optimistic prompt until its own dispatch is echoed", () => {
  const previous = Item.parse({ id: "previous", turnId: "turn", kind: "user_message", status: "completed", input: [text("previous")] });
  const other = (origin: "agent" | "fabric") => ({ ...previous, id: origin, origin }) as Item;
  const items = [previous, other("agent"), other("fabric"), { ...previous, id: "unrelated", dispatchId: "another-dispatch" }];
  const pending = { dispatchId: "submission", input: [text("pending")] };
  const echo = { ...previous, id: "native-item", dispatchId: pending.dispatchId };
  expect(hasPromptEcho(items, pending.dispatchId)).toBe(false);
  expect(hasPromptEcho([...items, echo], pending.dispatchId)).toBe(true);
  const view = emptyView({ model: null, effort: null, mode: "ask", planMode: false });
  const before = buildRows({ view: { ...view, items }, boundaries: turnBoundaries(items, null), pending });
  const after = buildRows({ view: { ...view, items: [...items, echo] }, boundaries: turnBoundaries(items, null) });
  expect(before.find(row => row.kind === "pending")?.key).toBe(after.find(row => row.kind === "item" && row.item.id === echo.id)?.key);
});

it("renders structured Fabric deliveries through the shared transcript prompt row", () => {
  const item = Item.parse({ id: "fabric", kind: "user_message", status: "completed", input: [text(note)], origin: "fabric", turnId: null });
  expect(renderToStaticMarkup(createElement(RowView, { row: { kind: "item", key: item.id, item } })))
    .toContain('class="fabric-delivery"');
});
