import { buildInput, restoreQueuedInput } from "./harness-fixture.ts";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Item, PendingRequest } from "@terret/protocol";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { saveText } from "../src/main/save-text.ts";
import { emptyDraft } from "../src/renderer/shell/composer-input.ts";
import { revisePlan, draftStore, setDrafts } from "../src/renderer/state/composer-drafts.ts";
import { TranscriptActionsContext } from "../src/renderer/transcript/actions.ts";
import { ItemView } from "../src/renderer/transcript/ItemView.tsx";
import { RequestCard } from "../src/renderer/transcript/RequestCard.tsx";

const markdown = "# Plan\r\n\r\n1. Keep **formatting** and café.\r\n";

it("saves the exact Markdown only to the chosen file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "terret-plan-"));
  try {
    const filePath = join(dir, "my plan.md");
    expect(await saveText(markdown, "md", async () => ({ canceled: true, filePath }))).toBe(false);
    await expect(saveText(markdown, "html", async () => ({ canceled: false, filePath }), true)).rejects.toThrow(/html/);
    expect(await readdir(dir)).toEqual([]);
    expect(await saveText(markdown, "md", async () => ({ canceled: false, filePath }))).toBe(true);
    expect(await readFile(filePath, "utf8")).toBe(markdown);
    await expect(saveText("other text", "md", async () => ({ canceled: false, filePath }), true)).rejects.toThrow("already exists");
    expect(await readFile(filePath, "utf8")).toBe(markdown);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("keeps the revision with the session draft and the feedback through a queue edit", () => {
  const session = { harness: "codex", cwd: "C:/work" };
  setDrafts({ first: { ...emptyDraft, text: "Use the existing file" }, second: emptyDraft });
  revisePlan("first", markdown);
  const input = buildInput(draftStore.getState().drafts.first!, "codex")!;
  expect(input).toEqual([{ type: "text", text: markdown, planAction: "revise" }, { type: "text", text: "Use the existing file" }]);
  expect(buildInput(restoreQueuedInput(emptyDraft, input, session), "codex")).toEqual(input);
  expect(draftStore.getState().drafts.second).toBe(emptyDraft);
  expect(buildInput({ ...draftStore.getState().drafts.first!, text: "" }, "codex")).toBeNull();
});

it("offers exports for both harnesses and keeps Claude's approval and feedback controls", () => {
  for (const harness of ["codex", "claude"]) {
    const onPlan = harness === "codex" ? vi.fn() : undefined;
    const item = Item.parse({ kind: "plan", id: "p", turnId: "t", status: "completed", text: markdown });
    const row = renderToStaticMarkup(createElement(TranscriptActionsContext.Provider, { value: { plan: onPlan } },
      createElement(ItemView, { item, harness })));
    const request = PendingRequest.parse({ kind: "plan_approval", id: "r", turnId: "t", itemId: "p", reason: null, plan: markdown });
    const card = renderToStaticMarkup(createElement(RequestCard, { request, onPlan, onRespond: vi.fn(), queued: 0 }));
    for (const html of [row, card]) {
      expect(html).toContain(">Copy</button>");
      expect(html).toContain(">Save</button>");
      expect(html.includes(">Implement</button>")).toBe(harness === "codex");
      expect(html.includes(">Revise</button>")).toBe(harness === "codex");
    }
    if (harness === "claude") {
      expect(card).toContain("Keep planning");
      expect(card).toContain("Proceed");
      expect(card).toContain("Feedback for another round");
    }
  }
});
