import { createHash } from "node:crypto";
import { managedAttachmentPrefix } from "@terret/protocol";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { historyToItems, type TranscriptMessage } from "../src/history.ts";
import { retainNativeAttachment } from "../src/native-attachments.ts";

const user = (uuid: string, content: unknown, extra: Partial<TranscriptMessage> = {}): TranscriptMessage => ({ type: "user", uuid, parent_tool_use_id: null, message: { role: "user", content }, ...extra });
const assistant = (uuid: string, content: unknown[]): TranscriptMessage => ({ type: "assistant", uuid, parent_tool_use_id: null, message: { role: "assistant", content } });

describe("historyToItems", () => {
  it.each([
    "[Request interrupted by user]",
    [{ type: "tool_result", tool_use_id: "tool", content: "[Request interrupted by user for tool use]" }],
  ])("recovers a pending Claude turn from the native interruption marker %j", async marker => {
    const settled: [string, string][] = [];
    const items = await historyToItems([[user("prompt", "Review the change."), user("interrupt", marker)]], [], undefined, {
      prompts: new Map(), turns: new Set(["prompt"]), settled: (turn, outcome) => settled.push([turn, outcome]),
    });
    expect(settled).toEqual([["prompt", "interrupted"]]);
    expect(items.map(item => item.id)).toEqual(["prompt"]);
  });

  it("preserves imported image and document bytes as reusable attachment parts", async () => {
    const folder = mkdtempSync(join(tmpdir(), "claude-attachments-"));
    onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
    const blocks = [
      { type: "image", source: { type: "base64", media_type: "image/png", data: "AQID" } },
      { type: "document", title: "Notes.md", source: { type: "text", media_type: "text/plain", data: "From the CLI" } },
    ];
    const source = [[user("source", blocks)]];
    const importAttachment = (bytes: Uint8Array, { extension }: { extension: string }) => {
      const name = `native-${createHash("sha256").update(bytes).digest("hex")}.${extension}`;
      mkdirSync(folder, { recursive: true });
      try { writeFileSync(join(folder, name), bytes, { flag: "wx" }); }
      catch (err) { if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err; }
      return managedAttachmentPrefix + name;
    };
    const read = () => historyToItems(source, [], block => retainNativeAttachment(importAttachment, block));
    const [prompt] = await read();
    if (prompt?.kind !== "user_message") throw new Error("Missing imported prompt");
    const [image, document] = prompt.input;
    if (image?.type !== "image" || document?.type !== "document") throw new Error("Missing imported files");
    expect(readFileSync(join(folder, image.path.slice(managedAttachmentPrefix.length)))).toEqual(Buffer.from([1, 2, 3]));
    expect(readFileSync(join(folder, document.path.slice(managedAttachmentPrefix.length)), "utf8")).toBe("From the CLI");
    expect(await read()).toEqual([prompt]);
    expect(readdirSync(folder)).toHaveLength(2);
  });

  it("keeps the native PDF title and counts its inline bytes when there is no local path", async () => {
    const data = Buffer.from("%PDF-1.7\n1 0 obj << /Type /Pages /Count 62 >> endobj").toString("base64");
    const block = { type: "document", title: "Quarterly report.pdf", source: { type: "base64", media_type: "application/pdf", data } };
    const [item] = await historyToItems([[user("u", [block])]]);
    expect(item).toMatchObject({ input: [{ type: "text", text: block.title }],
      documentUsage: { bytes: Buffer.byteLength(JSON.stringify(block)) + 1, pages: 62 } });
  });

  it("keeps a leading literal app preamble in imports with no stored delivery", async () => {
    const preamble = "<terret_instructions>\napp instructions\n</terret_instructions>";
    const block = { type: "text", text: preamble };
    const items = await historyToItems([[
      user("injected", [block, { type: "text", text: "from me" }, block]),
      user("quoted", [block]),
      user("other", [{ type: "text", text: "<terret_instructions>my words</terret_instructions>" }, block]),
    ]]);
    expect(items).toMatchObject([
      { id: "injected", input: [block, { type: "text", text: "from me" }, block] },
      { id: "quoted", input: [block] },
      { id: "other", input: [{ type: "text", text: "<terret_instructions>my words</terret_instructions>" }, block] },
    ]);
  });

  it("turns a Claude Code transcript into turns, replies and completed tools across pages", async () => {
    const items = await historyToItems([[
      user("u1", "<command-name>/clear</command-name>"),
      user("u2", "Fix the bug"),
      assistant("a1", [
        { type: "thinking", thinking: "Look first" },
        { type: "text", text: "Reading the file." },
        { type: "tool_use", id: "t1", name: "Read", input: { file_path: "C:/x/app.ts" } },
      ]),
    ], [
      user("u3", [{ type: "tool_result", tool_use_id: "t1", content: "const x = 1;" }]),
      assistant("a2", [{ type: "tool_use", id: "t2", name: "Edit", input: { file_path: "C:/x/app.ts", old_string: "1", new_string: "2" } }]),
      user("u4", [{ type: "tool_result", tool_use_id: "t2", content: "ok" }], {
        tool_use_result: { filePath: "C:/x/app.ts", structuredPatch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ["-const x = 1;", "+const x = 2;"] }] },
      }),
      assistant("a3", [{ type: "tool_use", id: "t3", name: "Bash", input: { command: "npm test" } }]),
      // Subagent chatter stays inside its Agent tool.
      { type: "assistant", uuid: "sub", parent_tool_use_id: "t9", message: { content: [{ type: "text", text: "hidden" }] } },
      user("u5", "Thanks"),
    ]]);

    expect(items.map((i) => i.kind)).toEqual(["user_message", "reasoning", "assistant_message", "tool", "tool", "tool", "user_message"]);
    expect(items[0]).toMatchObject({ id: "u2", turnId: "u2", input: [{ type: "text", text: "Fix the bug" }] });
    expect(items[3]).toMatchObject({ id: "t1", tool: "read", status: "completed", output: "const x = 1;", turnId: "u2" });
    expect(items[4]).toMatchObject({ id: "t2", tool: "edit", status: "completed" });
    expect((items[4] as { changes: { diff: string }[] }).changes[0]!.diff).toContain("+const x = 2;");
    // Never answered: the session ended mid-tool.
    expect(items[5]).toMatchObject({ id: "t3", status: "interrupted" });
    expect(items[6]).toMatchObject({ turnId: "u5" });
  });
});
