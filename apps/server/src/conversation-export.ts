import type { Item, SessionView } from "@terret/protocol";
import { deliveryRows } from "@terret/acf-agent";

function messageText(item: Extract<Item, { kind: "user_message" }>, numberedImages: boolean) {
  let image = 0;
  return item.input.map(part => {
    if (part.type === "text") return part.text;
    if (part.type === "image" && numberedImages) return `[Image #${++image}]`;
    if (part.type === "skill") return `/${part.name}`;
    return `[${part.name ?? part.type}]`;
  }).filter(Boolean).join("\n\n");
}

/** Keep Markdown in replies intact in both export formats. */
export function exportConversation(items: readonly Item[], format: "markdown" | "text", name: string, reasoning: boolean) {
  const markdown = format === "markdown";
  const sections: string[] = [];
  const add = (role: string, content: string) => {
    if (!content.trim()) return;
    const body = content.replace(/\r\n/g, "\n").replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
    sections.push(markdown ? `## ${role}\n\n${role === "Activity" ? body.replace(/^/gm, "    ") : body}`
      : `${role}\n${body}`);
  };
  for (const item of items) {
    switch (item.kind) {
      case "user_message": {
        const delivery = deliveryRows(item);
        if (!delivery) add("User", messageText(item, markdown));
        else for (const row of delivery) {
          if (row.kind === "notice") add("Team notice", row.text);
          else add(`Team message from ${row.sender.replace(/\s+/g, " ")}${row.unverified ? " (unverified)" : ""}`, row.body);
        }
        break;
      }
      case "assistant_message": add("Assistant", item.text); break;
      case "plan": add("Plan", item.text); break;
      case "reasoning": if (reasoning) add("Reasoning", item.text); break;
      case "tool": add("Activity", [item.title || item.name, item.output,
        ...item.changes.map(change => `${change.kind}: ${change.path}\n${change.diff}`)].filter(Boolean).join("\n")); break;
      case "todo": add("Activity", item.entries.map(todo => `- [${todo.status === "completed" ? "x" : " "}] ${todo.text}`).join("\n")); break;
      case "question": add("Activity", item.questions.map(q => q.question).join("\n")); break;
      case "notice": add("Activity", item.text); break;
      case "error": add("Activity", item.message); break;
      case "compaction": add("Activity", item.error ?? "Conversation compacted"); break;
    }
  }
  if (!sections.length) return "";
  return (markdown ? `# ${name} conversation\n\n` : "") + sections.join("\n\n") + "\n";
}

export function lastReply(items: readonly Item[]): string | null {
  const last = items.findLast(item => item.kind === "assistant_message" && item.status === "completed" && item.finalAnswer !== false && item.text.trim());
  return last?.kind === "assistant_message" ? last.text : null;
}

export function settledReply(view: SessionView) {
  return view.items.findLast(item => item.kind === "assistant_message" && item.status === "completed"
    && item.finalAnswer !== false && item.text.trim() && item.turnId && item.turnId !== view.activeTurnId);
}

/** Identify inherited team messages without copying their bodies into the recap turn. */
export function recapAttribution(items: readonly Item[]) {
  return items.flatMap(item => item.kind === "user_message" ? (deliveryRows(item) ?? []).flatMap(row =>
    row.kind === "message" ? [{ thread: row.thread, number: row.number, sender: row.sender, unverified: row.unverified }] : []) : [])
    .slice(-100).map(row => JSON.stringify(row)).join("\n");
}
