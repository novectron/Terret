import { deliveryRows } from "@terret/acf-agent";
import { attachmentLabel, type Item } from "@terret/protocol";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";

type Node = { type: string; value?: string; alt?: string | null; children?: Node[] };
const inline = new Set(["heading", "paragraph", "emphasis", "strong", "delete", "link", "linkReference"]);
const options = { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] };

function visible(node: Node): string {
  if (node.type === "definition") return "";
  if (node.type === "break") return " ";
  return node.children?.map(visible).join(inline.has(node.type) ? "" : " ") ?? node.value ?? node.alt ?? "";
}

export const searchWhitespace = (text: string) => text.replace(/\s+/g, " ").trim();
const parsed = new WeakMap<Item, string>();

/** Search the Markdown text and the same attachment labels shown in the transcript. */
export function messageText(item: Item) {
  const cached = parsed.get(item);
  if (cached !== undefined) return cached;
  const markdown = (text: string) => visible(fromMarkdown(text, options));
  let text = "";
  if (item.kind === "user_message") {
    const delivery = deliveryRows(item);
    text = delivery ? delivery.map(row => row.kind === "notice" ? row.text : `${row.sender} ${row.body}`).join(" ")
      : item.input.map(part => {
        if (part.type === "text") return markdown(part.text);
        if (part.type === "file") return `@${part.name ?? part.path.split(/[\\/]/).pop()}`;
        if (part.type === "skill") return `/${part.name}`;
        return attachmentLabel(part);
      }).join(" ");
  } else if (item.kind === "assistant_message" || item.kind === "plan") text = markdown(item.text);
  const body = searchWhitespace(text);
  parsed.set(item, body);
  return body;
}
