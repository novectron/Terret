import { createServer } from "node:http";
import { appendFileSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [, , dir, mode] = process.argv;
const port = Number(process.argv.find(arg => arg.startsWith("--port=")).split("=")[1]);
const sessionID = "ses_one";
const info = { id: sessionID, location: { directory: dir }, time: { created: 1, updated: 2 } };
const child = { ...info, id: "ses_child", parentID: sessionID, agent: "general", title: "Check" };
const shell = { id: "terminal", status: "running", command: "build", cwd: dir, metadata: { sessionID } };
if (mode === "parity") Object.assign(info, { cost: 2, tokens: { input: 50, output: 20, reasoning: 0, cache: { read: 0, write: 0 } } });
const state = join(dir, "messages.json");
const rows = existsSync(state) ? JSON.parse(readFileSync(state)) : [];
const model = { id: "m", providerID: "vendor", name: "Test", enabled: true, variants: [{ id: "high" }], limit: { context: 64000 } };
if (mode === "default-variant") info.model = { ...model, variant: "default" };
let stream;
let discovering = mode === "discovering";
let starting = mode === "discovering";
let copy;
let header;
const event = (type, data = {}) => stream.write("data: " + JSON.stringify({ type, data: { sessionID, ...data }, created: Date.now() }) + "\n\n");

createServer(async (req, res) => {
  if (req.headers.authorization !== "Basic " + Buffer.from("opencode:" + process.env.OPENCODE_PASSWORD).toString("base64"))
    return res.writeHead(401).end();
  const path = req.url.split("?")[0].slice(4);
  let raw = "";
  for await (const chunk of req) raw += chunk;
  const body = raw ? JSON.parse(raw) : {};
  appendFileSync(join(dir, "requests"), JSON.stringify({ path, method: req.method, body, pid: process.pid }) + "\n");
  const send = (data, extra = {}) => res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ data, ...extra }));
  const empty = () => res.writeHead(204).end();
  if (path === "/info") {
    if (starting) {
      starting = false;
      return res.writeHead(503).end();
    }
    if (mode !== "timeout") send(null, { version: mode === "old" ? "1.0.0" : mode.startsWith("steer-") ? "2.6.1" : "2.4.3", pid: process.pid });
    return;
  }
  if (path === "/event") {
    stream = res;
    stream.writeHead(200, { "Content-Type": "text/event-stream" });
    event("server.connected");
    return;
  }
  if (path === "/agent") return send([{ id: "build", name: "Build", mode: "primary" }, { id: "child", mode: "subagent" }]);
  if (path === "/provider") return send([{ id: "vendor", name: "Vendor" }]);
  if (path === "/model" && discovering) {
    discovering = false;
    return send([]);
  }
  if (path === "/model") return send([model]);
  if (path === "/model/default") return send(model);
  if (path === "/shell") return send(mode === "parity" ? [shell, { ...shell, id: "foreign", metadata: { sessionID: "other" } }] : []);
  if (path === "/command") return send([{ name: "lint" }, { name: "share" }]);
  if (path === "/experimental/mcp/terret") {
    header = body.config.headers.Authorization;
    return empty();
  }
  if (path.endsWith("/command") || path.endsWith("/compact")) {
    event("session.execution.started");
    if (path.endsWith("/compact")) {
      event("session.compaction.started", { reason: "manual", inputID: body.id });
      event("session.compaction.ended", { reason: "manual" });
      send({ id: body.id, sessionID });
    } else empty();
    event("session.execution.succeeded");
    return;
  }
  if (path === "/session" && mode === "pages") {
    const query = new URL(req.url, "http://localhost").searchParams;
    if (!query.has("cursor")) return send([info], { cursor: { next: "more" } });
    if (query.size !== 1) return res.writeHead(400).end();
    return send([{ ...info, id: "ses_two" }], { cursor: {} });
  }
  if (path === "/session") return req.method === "POST" ? send(info) : send([info], { cursor: {} });
  if (path === "/session/ses_one" && req.method === "GET") return send(info);
  if (path === "/session/ses_child") return send({ ...child, outcome: "succeeded" });
  if (path === "/session/ses_deleted")
    return res.writeHead(404, { "Content-Type": "application/json" }).end(JSON.stringify({ _tag: "SessionNotFoundError", message: "Deleted" }));
  if (path === "/session/ses_child/message") return send([
    { type: "user", id: "user", text: "Review", time: { created: 1 } },
    { type: "assistant", id: "answer", time: { created: 2 }, content: [{ type: "text", text: "Looks good" }] },
  ], { cursor: {} });
  if (path.endsWith("/instructions/entries")) return send([{ key: "terret", value: "old role" }]);
  if (path.endsWith("/prompt")) {
    const id = body.id;
    const receipt = () => send({ id: mode === "mismatch" ? "wrong" : id, sessionID, type: "user" });
    if (mode === "mismatch") return receipt();
    rows.push({ type: "user", id, metadata: body.metadata, text: body.text, time: { created: 1 } });
    if (body.delivery === "steer") {
      if (mode === "steer-lost") {
        writeFileSync(state, JSON.stringify(rows));
        return res.destroy();
      }
      if (mode === "steer-stop") {
        rows.pop();
        return receipt();
      }
      if (mode === "steer-cancel") {
        rows.pop();
        event("session.inbox.cancelled", { inboxID: id });
        return receipt();
      }
      if (mode === "steer-late") {
        receipt();
        return setTimeout(() => event("session.inbox.delivered", { inboxID: id }), 60);
      }
      if (mode === "steer-next") rows.splice(-1, 0, { type: "idle", id: "end", outcome: "succeeded", time: { created: 2 } });
      event("session.inbox.delivered", { inboxID: id });
      if (mode === "steer-early") {
        event("session.inbox.delivered", { inboxID: id });
        return setTimeout(receipt, 60);
      }
      return receipt();
    }
    if (mode !== "early") receipt();
    event("session.execution.started");
    if (mode.startsWith("steer-")) return;
    if (mode === "ask") {
      event("permission.asked", { id: "p", action: "bash", resources: ["echo ok"] });
      event("form.created", { form: { sessionID, id: "q", title: "Choose", fields: [
        { type: "string", key: "value", options: [{ label: "A", value: "a" }] },
      ] } });
      return;
    }
    const assistantMessageID = "a" + rows.length;
    if (mode === "parity") {
      event("permission.asked", { id: "permit", action: "read", resources: ["test.ts"], save: ["*.ts"] });
      event("shell.created", { info: shell });
      const content = [];
      for (const [name, metadata] of [
        ["todowrite", { todos: [{ content: "Review", status: "in_progress" }, { content: "Drop", status: "cancelled" }] }],
        ["todowrite", { todos: [{ content: 5 }] }],
        ["subagent", { sessionID: child.id }],
        ["task", { sessionID: "ses_deleted" }],
        ["todowrite", {}],
      ]) {
        const id = "call" + content.length;
        const tool = { assistantMessageID, id };
        event("session.tool.input.started", { ...tool, name });
        const input = name === "todowrite" && !metadata.todos ? { todos: [{ content: "Done", status: "completed" }] } : {};
        event("session.tool.called", { ...tool, input });
        event("session.tool.success", { ...tool, metadata, content: [] });
        content.push({ type: "tool", id, name, time: { created: 2, completed: 3 },
          state: { status: "completed", input, metadata, content: [] } });
      }
      rows.push({ type: "assistant", id: assistantMessageID, time: { created: 2 }, content });
      writeFileSync(state, JSON.stringify(rows));
      event("session.step.started", { model });
      const tokens = { input: 100, output: 15, reasoning: 5, cache: { read: 30, write: 10 } };
      event("session.step.ended", { tokens });
      event("session.usage.updated", { cost: 2.25, tokens: { ...tokens, input: 150, output: 35 } });
      return;
    }
    if (mode === "edit") {
      const tool = { assistantMessageID, id: "call" };
      const input = { patchText: "*** Begin Patch\n*** Update File: f\n@@\n-before\n+after\n*** End Patch\n" };
      const patch = "Index: f\n===\n--- f\n+++ f\n@@ -1,1 +1,1 @@\n-before\n+after\n";
      const metadata = { files: [{ file: "f", patch, status: "modified" }] };
      event("session.tool.input.started", { ...tool, name: "patch" });
      event("session.tool.called", { ...tool, input });
      event("permission.asked", { id: "edit", action: "edit", resources: ["f"],
        source: { type: "tool", messageID: assistantMessageID, id: tool.id }, metadata: { ...metadata, filepath: "f", diff: patch } });
      rows.push({ type: "assistant", id: assistantMessageID, time: { created: 2 }, content: [
        { type: "tool", id: tool.id, name: "patch", time: { created: 2, completed: 3 },
          state: { status: "completed", input, metadata, content: [] } },
      ] });
      writeFileSync(state, JSON.stringify(rows));
      event("session.tool.success", { ...tool, metadata, content: [] });
      return event("session.execution.succeeded");
    }
    rows.push({ type: "assistant", id: assistantMessageID, time: { created: 2 }, content: [{ type: "text", text: "ok" }] },
      { type: "idle", id: "idle" + rows.length, outcome: "succeeded", time: { created: 3 } });
    writeFileSync(state, JSON.stringify(rows));
    if (mode === "drop") return stream.end();
    if (header) {
      event("session.tool.input.started", { assistantMessageID, id: "tool", name: "read" });
      event("session.tool.success", { assistantMessageID, id: "tool", content: [{ type: "text", text: header }] });
    }
    event("session.text.delta", { assistantMessageID, ordinal: 0, delta: "ok" });
    event("session.execution.succeeded");
    if (mode === "early") setTimeout(receipt, 50);
    return;
  }
  if (path.endsWith("/permission/permit/reply")) {
    event("shell.exited", { id: shell.id });
    event("session.execution.succeeded");
    return empty();
  }
  if (path.endsWith("/permission/p/reply"))
    return res.writeHead(404, { "Content-Type": "application/json" }).end(JSON.stringify({ _tag: "PermissionNotFoundError", message: "Gone" }));
  if (path.endsWith("/interrupt")) {
    event("session.execution.interrupted");
    return send(null, { interrupted: true });
  }
  if (path.endsWith("/permission") || path.endsWith("/form") || path.endsWith("/inbox")) return send([]);
  if (path.endsWith("/message") && mode === "late") {
    const query = new URL(req.url, "http://localhost").searchParams;
    if (!query.has("cursor")) return send([], { cursor: { next: "more" } });
    if (query.has("order")) return res.writeHead(400).end();
  }
  if (path.endsWith("/message")) return send(path.includes("ses_copy") ? copy : rows, { cursor: {} });
  if (path.endsWith("/fork")) {
    copy = rows.slice(0, body.before ? rows.findIndex(m => m.id === body.before) : rows.length).map(m => ({ ...m, id: "copy_" + m.id }));
    return send({ ...info, id: "ses_copy" });
  }
  if (path.endsWith("/revert/stage")) return send({ messageID: body.messageID });
  empty();
}).listen(port, "127.0.0.1");
