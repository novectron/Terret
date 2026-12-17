import { pdfPageCount } from "@terret/platform/pdf";
import type { HarnessContext } from "@terret/harness-api";
import { maxAttachmentBytes, type InputPart } from "@terret/protocol";

type InlinePart = { type: string; title?: string; source?: { type?: string; media_type?: string; data?: string; url?: string } };

/** Keep native payloads out of streamed transcript pages and address their copies by content. */
export function retainNativeAttachment(
  importAttachment: NonNullable<HarnessContext["importAttachment"]>,
  { type, title, source }: InlinePart,
): InputPart | undefined {
  if (type === "image" && source?.type === "url" && /^https?:\/\//.test(source.url ?? ""))
    return { type: "image", path: source.url!, name: title };
  const image = type === "image" && /^image\/(png|jpeg|gif|webp)$/.exec(source?.media_type ?? "")?.[1];
  const pdf = type === "document" && source?.media_type === "application/pdf";
  const text = type === "document" && source?.media_type === "text/plain";
  const data = source?.data;
  if (!data || data.length > Math.ceil(maxAttachmentBytes / 3) * 4 ||
    (!(image || pdf) || source?.type !== "base64") && (!text || source?.type !== "text")) return;
  const bytes = Buffer.from(data, text ? "utf8" : "base64");
  if (!bytes.length || bytes.length > maxAttachmentBytes) return;
  const extension = image || (pdf ? "pdf" : "txt");
  const path = importAttachment(bytes, { extension, mediaType: source!.media_type! });
  if (image) return { type: "image", path, name: title || "Image", size: bytes.length };
  return { type: "document", path, name: title || (pdf ? "Document.pdf" : "Document.txt"), size: bytes.length,
    mediaType: pdf ? "application/pdf" : "text/plain", ...(pdf && { pages: pdfPageCount(bytes) }) };
}
