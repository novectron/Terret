import { readFile } from "node:fs/promises";
import { basename, extname } from "node:path";
import { pathToFileURL } from "node:url";
import type { ContentBlock } from "@agentclientprotocol/sdk/unstable";
import type { SessionAvailability, UserInput } from "@terret/protocol";
import { AcpError } from "./connection.ts";

const images = new Map([[".png", "image/png"], [".gif", "image/gif"], [".webp", "image/webp"],
  [".jpg", "image/jpeg"], [".jpeg", "image/jpeg"]]);

export async function promptParts(input: UserInput, available: SessionAvailability): Promise<ContentBlock[]> {
  return Promise.all(input.map(async (part): Promise<ContentBlock> => {
    if (part.type === "text") return { type: "text", text: part.text };
    if (part.type === "skill") return { type: "text", text: "/" + part.name };
    if (!available.attachmentTypes?.includes(part.type === "document" ? part.mediaType : part.type))
      throw new AcpError("This agent cannot receive this attachment.");
    const uri = pathToFileURL(part.path).href;
    if (part.type === "file") return { type: "resource_link", uri, name: part.name ?? basename(part.path) };
    if (part.type === "image") {
      const mimeType = images.get(extname(part.path).toLowerCase());
      if (!mimeType) throw new AcpError("Unsupported image type.");
      return { type: "image", data: await readFile(part.path, "base64"), mimeType };
    }
    const mimeType = part.mediaType;
    return { type: "resource", resource: mimeType === "text/plain"
      ? { uri, mimeType, text: await readFile(part.path, "utf8") }
      : { uri, mimeType, blob: await readFile(part.path, "base64") } };
  }));
}
