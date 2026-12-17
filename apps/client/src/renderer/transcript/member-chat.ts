import { chatInput, teamClosing } from "@terret/acf-agent";
import type { Item, SessionView } from "@terret/protocol";

/** An exact team closing cannot contain a question, error, or action the user needs. */
export function memberChatView(view: SessionView): SessionView {
  const items: Item[] = [];
  let stripped = false;
  for (const item of view.items) {
    if (item.kind === "user_message") {
      const input = chatInput(item);
      if (input !== item.input) stripped = true;
      if (input.length) items.push(input === item.input ? item : { ...item, input });
    } else if (item.kind !== "assistant_message" || !item.teamReply || item.finalAnswer === false || item.text.trim() !== teamClosing) items.push(item);
  }
  return stripped || items.length !== view.items.length ? { ...view, items } : view;
}
