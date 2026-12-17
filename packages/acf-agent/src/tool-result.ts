export type ToolResult = { content: string; isError: boolean };

/** Format a team operation for the agent tool transport. */
export function renderToolResult(result: { ok: true; value: unknown } | { ok: false; error: { code: string; message: string }; items?: unknown }): ToolResult {
  if (!result.ok) {
    const items = result.items ? "\n" + JSON.stringify(result.items) : "";
    return { content: `${result.error.code}: ${result.error.message}${items}`, isError: true };
  }
  return { content: typeof result.value === "string" ? result.value : JSON.stringify(result.value), isError: false };
}

