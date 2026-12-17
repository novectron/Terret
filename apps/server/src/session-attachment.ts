import { attachmentPath, attachmentViewerCache } from "@terret/store";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { extname, isAbsolute, join, resolve } from "node:path";
import { checkAttachmentSize, decodeDocumentText, type InputPart } from "@terret/protocol";

import { readBoundedFile, validWindowsFileName } from "./local-file.ts";

const images: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };
type Attachment = Extract<InputPart, { type: "image" | "document" }>;

export async function sessionAttachment(dataDir: string, cwd: string, part: Attachment, forOpen: boolean) {
  if (part.type === "image" && /^https?:\/\//i.test(part.path)) return { url: part.path };
  const inline = part.type === "image" && /^data:image\/(png|jpeg|gif|webp);base64,([A-Za-z0-9+/=]+)$/.exec(part.path);
  const name = part.name || (part.type === "image" ? "Image" : "Document");
  const extension = part.type === "document" ? part.mediaType === "application/pdf" ? "pdf" : "txt"
    : inline ? inline[1]! : extname(part.path).slice(1).toLowerCase();
  if (part.type === "image" && !Object.hasOwn(images, extension)) throw new Error("This image format cannot be opened.");

  let bytes: Buffer;
  if (inline) {
    checkAttachmentSize(name, Math.floor(inline[2]!.length / 4) * 3 - (inline[2]!.endsWith("==") ? 2 : inline[2]!.endsWith("=") ? 1 : 0));
    bytes = Buffer.from(inline[2]!, "base64");
  } else {
    const path = attachmentPath(dataDir, part.path) ?? resolve(cwd, part.path);
    const normalized = path.replaceAll("\\", "/");
    if (normalized.startsWith("//") || !validWindowsFileName(normalized) || !isAbsolute(path))
      throw new Error("This attachment path cannot be opened.");
    const before = await lstat(path, { bigint: true }).catch(err => {
      if (["ENOENT", "ENOTDIR"].includes(err.code)) throw new Error("The saved attachment is missing.");
      throw err;
    });
    if (!before.isFile()) throw new Error("The attachment is no longer a file.");
    bytes = await readBoundedFile(path, before, "The attachment changed. Open it again.", info => {
      const size = Number(info.size);
      checkAttachmentSize(name, size);
      return size;
    }, true);
  }

  const text = extension === "txt" ? decodeDocumentText(bytes, name) : undefined;
  if (extension === "pdf" && !bytes.subarray(0, 1024).includes("%PDF-")) throw new Error("The attachment is no longer a PDF.");
  if (!forOpen) return {
    image: part.type === "image" ? `data:${images[extension]};base64,${bytes.toString("base64")}` : undefined,
    text: text?.slice(0, 64_000), truncated: text !== undefined && text.length > 64_000 };

  // Native opening always uses a managed copy with an inert extension for source files.
  const folder = attachmentViewerCache(dataDir);
  const openPath = join(folder, "open-" + createHash("sha256").update(bytes).digest("hex") + "." + extension);
  await mkdir(folder, { recursive: true });
  const temp = join(folder, randomUUID() + ".tmp");
  try {
    await writeFile(temp, bytes, { flag: "wx" });
    await rename(temp, openPath);
  } finally { await rm(temp, { force: true }); }
  return { openPath };
}
