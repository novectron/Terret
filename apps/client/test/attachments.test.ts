import { attachmentPath, attachmentViewerCache } from "@terret/store";
import { buildInput } from "./harness-fixture.ts";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { maxAttachmentBytes, type Item } from "@terret/protocol";
import { expect, it, onTestFinished } from "vitest";
import { attachmentToOpen, readAttachment, saveAttachment } from "../src/main/attachments.ts";
import { emptyDraft } from "../src/renderer/shell/composer-input.ts";

it("snapshots PDF and text files even when the picker supplies no MIME type", async () => {
  const root = await mkdtemp(join(tmpdir(), "terret-attachments-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const pdf = Buffer.from("%PDF-1.7\n1 0 obj\n<< /Type /Pages /Kids [2 0 R] /Count 1 >>\nendobj\n");
  const part = await saveAttachment(root, pdf, "Weekly brief.PDF", "");
  expect(part).toMatchObject({ type: "document", name: "Weekly brief.PDF", mediaType: "application/pdf", pages: 1, size: pdf.length });
  expect(await readFile(attachmentPath(root, part.path)!)).toEqual(pdf);
  for (const name of ["notes.txt", "summary.md", "sales.csv", "config.json", "main.ts", "Makefile"]) {
    const bytes = Buffer.from("a,b\r\nπ,2\r\n");
    const text = await saveAttachment(root, bytes, name, "");
    expect(text).toMatchObject({ type: "document", name, mediaType: "text/plain", size: bytes.length });
    expect(await readFile(attachmentPath(root, text.path)!)).toEqual(bytes);
  }
  const utf16 = Buffer.from("\ufeffWrite-Host 'π'\r\n", "utf16le");
  const script = await saveAttachment(root, utf16, "example.ps1", "");
  expect(await readFile(attachmentPath(root, script.path)!)).toEqual(utf16);
});

it("rebuilds an image preview from the saved copy and reports a removed file", async () => {
  const root = await mkdtemp(join(tmpdir(), "terret-draft-image-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const bytes = Buffer.from([1, 2, 3]);
  const image = await saveAttachment(root, bytes, "example.png", "image/png");
  expect(await readAttachment(root, image.path, true)).toEqual({ missing: false, preview: "data:image/png;base64,AQID" });
  expect(await readAttachment(join(root, "other"), image.path, true)).toEqual({ missing: true });
  const relocated = join(root, "moved");
  await mkdir(relocated);
  await rename(join(root, "attachments"), join(relocated, "attachments"));
  expect(await readAttachment(relocated, image.path, true)).toEqual({ missing: false, preview: "data:image/png;base64,AQID" });
  await rm(attachmentPath(relocated, image.path)!);
  expect(await readAttachment(relocated, image.path, true)).toEqual({ missing: true });
});

it("opens only prepared attachment copies with safe extensions in the local data folder", async () => {
  const root = await mkdtemp(join(tmpdir(), "terret-open-attachment-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const name = "open-" + "a".repeat(64) + ".txt";
  await mkdir(attachmentViewerCache(root), { recursive: true });
  const file = join(attachmentViewerCache(root), name);
  await Promise.all([writeFile(file, "notes"), writeFile(join(root, name), "outside")]);
  await expect(attachmentToOpen(root, file)).resolves.toBe(await realpath(file));
  await expect(attachmentToOpen(root, join(root, name))).rejects.toThrow(/saved conversation attachment/);
  await expect(attachmentToOpen(root, file.replace(/txt$/, "ps1"))).rejects.toThrow(/saved conversation attachment/);
});

it("explains unsupported formats, binary text and oversized attachments", async () => {
  await expect(saveAttachment("", Buffer.from("PK"), "report.docx", "")).rejects.toThrow(/report.docx.*PDF.*plain-text.*source code/);
  await expect(saveAttachment("", Buffer.from([0xff]), "data.txt", "")).rejects.toThrow(/UTF-8 plain text/);
  await expect(saveAttachment("", Buffer.alloc(maxAttachmentBytes + 1), "large.pdf", "")).rejects.toThrow(/large.pdf.*20 MiB/);
});

it("catches aggregate Claude limits before sending or queuing, including base64 overhead", () => {
  const pdf = { type: "document", path: "file.pdf", name: "brief.pdf", mediaType: "application/pdf", pages: 1, size: 12_000_000 } as const;
  const draft = { ...emptyDraft, attachments: [{ id: "chip-1", part: pdf }, { id: "chip-16", part: pdf }] };
  expect(() => buildInput(draft, "claude")).toThrow(/too large together/);
  const sent: Item = { kind: "user_message", id: "u", turnId: "t", status: "completed", startedAt: null, completedAt: null, input: [pdf] };
  expect(() => buildInput({ ...draft, attachments: [{ id: "chip-1", part: pdf }] }, "claude", [], false, null, [sent])).toThrow(/too large together/);
  const unknown = { ...draft, attachments: [{ id: "chip-1", part: { ...pdf, pages: undefined } }] };
  expect(() => buildInput(unknown, "claude")).toThrow(/count the pages in brief.pdf/);
  expect(buildInput(unknown, "codex")).toEqual([unknown.attachments[0]!.part]);
  expect(buildInput(draft, "codex")).toEqual([pdf, pdf]);
  expect(() => buildInput({ ...draft, attachments: [{ id: "chip-1", part: { ...pdf, pages: 101 } }] }, "claude")).toThrow(/100 pages/);
});
