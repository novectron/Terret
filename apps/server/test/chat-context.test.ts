import { expect, it, vi } from "vitest";
import { call, fixture } from "./team-host-fixture.ts";

it.each(["claude", "codex"])("limits %s chat tools to delivered references and current scope", async harness => {
  const f = await fixture();
  for (const adapter of [f.claude, f.codex]) vi.spyOn(adapter, "catalog").mockResolvedValue({
    models: [], modes: [], commands: [],
  });
  const projectId = f.project.id;
  const source = await f.client.request("session.create", { projectId, harness: harness === "claude" ? "codex" : "claude", draft: {} });
  const { items } = f.server.sessions.repos;
  const save = (id: string, text: string, teamReply = false) => items.upsertItem(source.id, id, null,
    { kind: "assistant_message", id, turnId: null, status: "completed", startedAt: 1, text, teamReply });
  save("a", "Choose B");
  save("b", "private", true);
  await f.client.request("settings.set", { integrations: { delegation: false } });
  const target = await f.client.request("session.create", { projectId, harness, draft: {} });
  const tools = harness === "claude" ? await f.claudeTools() : await f.codexTools();
  const read = () => call(tools, "read_chat", { chatId: source.id });
  await expect(read()).rejects.toThrow(/unavailable/);
  const sent = await f.client.request("session.send", { sessionId: target.id,
    input: [{ type: "text", text: "reference", chat: { id: source.id, title: "old" } }] });
  if (harness === "codex") f.rpc.echo(sent.turnId!, f.rpc.calls("turn/start").at(-1));
  await vi.waitFor(async () => expect((await read()).messages.map((m: { text: string }) => m.text)).toEqual(["Choose B"]));
  save("c", "Correction: choose A");
  expect((await read()).messages).toHaveLength(2);
  expect((await call(tools, "search_chats", { query: "private" })).messages).toEqual([]);
  expect((await call(tools, "search_chats", { query: "choose" })).messages[0].messageId).toBe("c");
  await f.client.request("settings.set", { integrations: { chatAccess: "off" } });
  await expect(read()).rejects.toThrow(/unavailable/);
});
