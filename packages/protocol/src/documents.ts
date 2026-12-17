import type { InputPart, Item } from "./harness.ts";
import { z } from "zod";

export const DocumentInput = z.object({
  type: z.literal("document"),
  path: z.string().min(1),
  name: z.string().min(1),
  mediaType: z.enum(["application/pdf", "text/plain"]),
  size: z.number().int().nonnegative().optional(),
  encodedBytes: z.number().int().nonnegative().optional(),
  pages: z.number().int().positive().optional(),
});
export type DocumentInput = z.infer<typeof DocumentInput>;

export function attachmentLabel(part: Extract<InputPart, { type: "image" | "document" }>): string {
  if (part.type === "image" && /^(https?:|data:)/i.test(part.path)) return part.name || "Image";
  const name = part.name || part.path.split(/[\\/]/).pop() || "Image";
  if (part.size === undefined) return name;
  const size = part.size < 1024 ? `${part.size} B` : part.size < 1024 * 1024
    ? `${+(part.size / 1024).toFixed(1)} KiB` : `${+(part.size / (1024 * 1024)).toFixed(1)} MiB`;
  const kind = part.type === "image" ? part.path.split(".").pop()?.toUpperCase()
    : part.mediaType === "application/pdf" ? "PDF" : "Plain text";
  const pages = part.type === "document" && part.pages;
  return [name, kind, size, pages && `${pages} ${pages === 1 ? "page" : "pages"}`].filter(Boolean).join(" · ");
}

// Keep the existing Terret attachment limit, including before reading a browser File.
export const maxAttachmentBytes = 20 * 1024 * 1024;
export function checkAttachmentSize(name: string, size: number) {
  if (size > maxAttachmentBytes) throw new Error(`${name} is too large. Choose a file of 20 MiB or less.`);
}

const textExtensions = new Set((
  "txt text md markdown mdx rst csv tsv json jsonl ndjson yaml yml toml xml html htm css scss sass less " +
  "js jsx mjs cjs ts tsx mts cts py pyi rb rs go java kt kts scala c h cc hh cpp hpp cxx hxx cs fs fsx vb " +
  "swift m mm php lua pl pm r sh bash zsh fish ps1 psm1 psd1 bat cmd sql dart vue svelte ex exs erl " +
  "hrl hs clj cljs groovy asm s zig jl tex ini cfg conf log diff patch properties graphql proto cmake tf " +
  "ml mli f f90 el lisp scm awk sol v vhd vhdl"
).split(" "));

export function documentMediaType(name: string): DocumentInput["mediaType"] {
  const lower = name.toLowerCase();
  if (lower.endsWith(".pdf")) return "application/pdf";
  if (textExtensions.has(/\.([^.]+)$/.exec(lower)?.[1] ?? "") || ["dockerfile", "makefile", "gemfile", "rakefile"].includes(lower)) return "text/plain";
  throw new Error(`Cannot attach ${name}. Choose a PDF, plain-text file (TXT, Markdown, CSV, JSON or source code), or PNG, JPEG, GIF or WebP image.`);
}

export function decodeDocumentText(bytes: Uint8Array, name: string): string {
  // A BOM identifies UTF-16 text from Windows editors and PowerShell.
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? "utf-16le"
    : bytes[0] === 0xfe && bytes[1] === 0xff ? "utf-16be" : "utf-8";
  try {
    const text = new TextDecoder(encoding, { fatal: true }).decode(bytes);
    if (!text.includes("\0")) return text;
  } catch { /* Report binary data and invalid encodings with the supported choices. */ }
  throw new Error(`${name} must contain UTF-8 plain text or BOM-marked UTF-16 text.`);
}

export type DocumentUsage = { bytes: number; pages: number };

export function documentUsage(part: DocumentInput): DocumentUsage {
  const pdf = part.mediaType === "application/pdf";
  const size = part.size ?? 0;
  return { bytes: part.encodedBytes ?? (pdf ? 4 * Math.ceil(size / 3) : size),
    pages: pdf ? part.pages ?? Infinity : 0 };
}

/** Existing transcripts may only have the snapshot size, before encoded sizes were recorded. */
export function sentDocumentUsage(items: readonly Item[]): DocumentUsage {
  let bytes = 0, pages = 0;
  for (const item of items) {
    if (item.kind !== "user_message") continue;
    if (item.documentUsage) {
      bytes += item.documentUsage.bytes;
      pages += item.documentUsage.pages ?? Infinity;
      continue;
    }
    for (const part of item.input) {
      if (part.type !== "document") continue;
      const usage = documentUsage(part);
      bytes += usage.bytes;
      pages += usage.pages;
    }
  }
  return { bytes, pages };
}

export const managedAttachmentPrefix = "terret-attachment:";
