import { attachmentFolder, attachmentPath, attachmentViewerCache, newAttachmentId } from "@terret/store";
import { pdfPageCount } from "@terret/platform/pdf";
import { lstat, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, relative } from "node:path";
import { checkAttachmentSize, decodeDocumentText, documentMediaType, type InputPart } from "@terret/protocol";

/** Picker, drop and clipboard files all get a durable snapshot before entering the draft. */
export async function saveAttachment(root: string, bytes: Uint8Array, name: string, mime: string) {
  if (!(bytes instanceof Uint8Array) || typeof name !== "string" || typeof mime !== "string") throw new Error("Invalid attachment.");
  checkAttachmentSize(name, bytes.byteLength);
  const ext = extname(name).toLowerCase();
  const imageExt = [".png", ".jpg", ".jpeg", ".gif", ".webp"].includes(ext) ? ext
    : !ext && /^image\/(png|jpeg|gif|webp)$/.test(mime) ? "." + mime.slice(6) : null;
  const dir = attachmentFolder(root);
  // Only a validated extension enters the storage path. The original name is display metadata.
  let part: Extract<InputPart, { type: "document" | "image" }>;
  if (imageExt) {
    part = { type: "image", name, size: bytes.byteLength, path: newAttachmentId(imageExt) };
  } else {
    const mediaType = documentMediaType(name);
    let pages: number | undefined;
    if (mediaType === "text/plain") decodeDocumentText(bytes, name);
    else {
      if (!Buffer.from(bytes.subarray(0, 1024)).includes("%PDF-")) throw new Error(`${name} must contain a PDF document.`);
      pages = pdfPageCount(bytes);
    }
    part = { type: "document", name, mediaType, size: bytes.byteLength, ...(pages && { pages }),
      path: newAttachmentId(/^.[a-z0-9]+$/.test(ext) ? ext : ".txt") };
  }
  await mkdir(dir, { recursive: true });
  await writeFile(attachmentPath(root, part.path)!, bytes, { flag: "wx" });
  return part;
}

/** Only Terret's own image copies may supply bytes to the renderer. */
export async function readAttachment(root: string, id: string, preview: boolean) {
  const path = attachmentPath(root, id);
  if (!path) return { missing: true };
  try {
    const info = await lstat(path);
    if (!info.isFile() || relative(attachmentFolder(await realpath(root)), dirname(await realpath(path)))) return { missing: true };
    if (!preview) return { missing: false };
    const ext = extname(path).slice(1).toLowerCase();
    if (info.nlink !== 1 || !/^(png|jpe?g|gif|webp)$/.test(ext)) return { missing: false };
    checkAttachmentSize(basename(path), info.size);
    return { missing: false, preview: "data:image/" + (ext === "jpg" ? "jpeg" : ext) + ";base64," + (await readFile(path)).toString("base64") };
  } catch (err) {
    if (["ENOENT", "ENOTDIR"].includes((err as NodeJS.ErrnoException).code ?? "")) return { missing: true };
    throw err;
  }
}

/** The system viewer may only receive a regular copy prepared by the server. */
export async function attachmentToOpen(root: string, path: string) {
  if (typeof path !== "string" || !/^open-[a-f0-9]{64}\.(txt|pdf|png|jpe?g|gif|webp)$/i.test(basename(path)))
    throw new Error("Choose a saved conversation attachment.");
  const folder = await realpath(attachmentViewerCache(root));
  const canonical = await realpath(path);
  const info = await lstat(path);
  if (!info.isFile() || info.nlink !== 1 || relative(folder, dirname(canonical)))
    throw new Error("Choose a saved conversation attachment.");
  return canonical;
}
