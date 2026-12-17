import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { ItemEvent } from "@terret/protocol";
import { blockToItem, SPECIAL_TOOLS, toolItem } from "./mapping.ts";

type StreamEvent = Extract<SDKMessage, { type: "stream_event" }>["event"];

/** Deltas name a block index. Keep the native tool-use ID so the final input replaces the preview. */
function streamToolInput(ids: Map<number, string>, event: StreamEvent, turnId: string | null, root: boolean): ItemEvent | undefined {
  if (event.type === "content_block_start" && event.content_block.type === "tool_use") {
    const { id, name } = event.content_block;
    // These root tools have dedicated plan, todo and request rows.
    if (root && SPECIAL_TOOLS.includes(name)) return;
    ids.set(event.index, id);
    return { type: "item.started", item: { ...toolItem(id, turnId, name, {}, Date.now()), partialInput: "" } };
  }
  if (event.type === "content_block_stop") ids.delete(event.index);
  if (event.type === "content_block_delta" && event.delta.type === "input_json_delta") {
    const itemId = ids.get(event.index);
    if (itemId) return { type: "item.delta", itemId, field: "partialInput", delta: event.delta.partial_json };
  }
}

type BlockKind = "text" | "thinking";

export class ClaudeStreamBlocks {
  private messageId?: string;
  private readonly toolIds = new Map<number, string>();
  private readonly blocks = new Map<string, Map<number, BlockKind>>();

  frame(event: StreamEvent, turnId: string | null, root: boolean): ItemEvent | undefined {
    if (event.type === "message_start") {
      this.messageId = event.message.id;
      this.toolIds.clear();
      return;
    }
    const messageId = this.messageId;
    if (!messageId) return;
    const tool = streamToolInput(this.toolIds, event, turnId, root);
    if (tool) return tool;

    if (event.type === "content_block_start") {
      const { type } = event.content_block;
      if (type !== "text" && type !== "thinking") return;
      const blocks = this.blocks.get(messageId) ?? new Map<number, BlockKind>();
      blocks.set(event.index, type);
      this.blocks.set(messageId, blocks);
      const item = blockToItem({ type }, { id: messageId + ":" + event.index, turnId, status: "in_progress",
        startedAt: root ? Date.now() : null, completedAt: null }, { messageId: root && type === "text" ? messageId : undefined })!;
      return { type: "item.started", item };
    }
    if (event.type !== "content_block_delta" || !this.blocks.get(messageId)?.has(event.index)) return;
    const delta = event.delta.type === "text_delta" ? event.delta.text : event.delta.type === "thinking_delta" ? event.delta.thinking : null;
    if (delta) return { type: "item.delta", itemId: messageId + ":" + event.index, field: "text", delta };
  }

  complete(messageId: string, type: BlockKind): string | undefined {
    const blocks = this.blocks.get(messageId);
    if (!blocks) return;
    for (const [index, kind] of blocks) {
      if (kind !== type) continue;
      blocks.delete(index);
      if (!blocks.size) this.blocks.delete(messageId);
      return messageId + ":" + index;
    }
  }

  stop() {
    this.messageId = undefined;
    this.toolIds.clear();
  }

  clear() {
    this.stop();
    this.blocks.clear();
  }
}
