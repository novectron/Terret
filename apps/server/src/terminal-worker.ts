import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { join } from "node:path";
import { WebSocket, WebSocketServer } from "ws";
import { ErrorCode, RpcError, WorkerRequest, type WorkerEndpoint } from "@terret/protocol";
import { isProcessAlive, lockTerminalHost, workerPath } from "./discovery.ts";
import { createLogger } from "./log.ts";
import { TerminalHost } from "./terminal-host.ts";

const IDLE_GRACE_MS = 3000;
const dataDir = process.argv[2]!;
let terretPid = Number(process.argv[3]) || undefined;
mkdirSync(dataDir, { recursive: true, mode: 0o700 });
const log = createLogger(join(dataDir, "logs", "terret-terminal-worker.log"));

// An OS-backed lock is released even on a hard crash. Only its holder may publish or remove discovery.
const lock = lockTerminalHost(dataDir);
if (!lock) process.exit(3);

const pipe = "\\\\.\\pipe\\terret-terminal-" + randomUUID();
const token = randomBytes(32).toString("base64url");
const expected = Buffer.from(`Bearer ${token}`);
const http = createServer((_req, res) => res.writeHead(404).end());
const sockets = new WebSocketServer({ server: http, maxPayload: 8 * 1024 * 1024, verifyClient: ({ req }: { req: IncomingMessage }) => {
  const auth = Buffer.from(req.headers.authorization ?? "");
  return !stopping && auth.length === expected.length && timingSafeEqual(auth, expected);
} });
let idle: NodeJS.Timeout | undefined;
let stopping = false;
const host = new TerminalHost(event => {
  const frame = JSON.stringify({ event });
  for (const ws of sockets.clients) if (ws.readyState === WebSocket.OPEN) ws.send(frame);
  if (event.type === "closed") checkIdle();
}, log);

function checkIdle() {
  clearTimeout(idle);
  // An exited tab still owns its final screen until the user closes it.
  if (!stopping && !sockets.clients.size && !host.tabs().length) {
    idle = setTimeout(() => void stop(), IDLE_GRACE_MS);
  }
}

async function stop(update?: { ws: WebSocket; id: number }) {
  if (stopping) return;
  stopping = true;
  clearTimeout(idle);
  clearInterval(ownerWatch);
  const closed = new Promise<void>(resolve => http.close(() => resolve()));
  await host.disposeAll();
  if (update && update.ws.readyState === WebSocket.OPEN) {
    const result = host.pendingExits().length ? "pending" : null;
    await new Promise<void>(resolve => update.ws.send(JSON.stringify({ id: update.id, result }), () => resolve()));
  }
  for (const ws of sockets.clients) ws.terminate();
  http.closeAllConnections();
  await closed;
  rmSync(workerPath(dataDir), { force: true });
  lock!.close();
  // node-pty can keep its ConPTY helper threads referenced after the last shell exits.
  process.exit(0);
}

// The desktop main process outlives every server restart, including a restart with no window connected.
const ownerWatch = setInterval(() => {
  if (terretPid && !isProcessAlive(terretPid)) void stop();
}, 500);

sockets.on("connection", ws => {
  clearTimeout(idle);
  ws.on("error", () => ws.terminate());
  ws.on("close", checkIdle);
  for (const tab of host.tabs()) ws.send(JSON.stringify({ event: { type: "tab", tab } }));
  ws.send(JSON.stringify({ ready: true }));
  ws.on("message", async data => {
    if (stopping) return;
    let id: number | undefined;
    try {
      const req = WorkerRequest.parse(JSON.parse(data.toString()));
      id = req.id;
      let result: string | null = null;
      if (req.command.op === "shutdown") {
        // A new tab can arrive from another connection after the server counted work.
        const active = new Set(req.command.active);
        if (req.command.pid !== process.pid || host.tabs().some(t => t.exitCode === null && !active.has(t.terminalId)))
          throw new RpcError(ErrorCode.Conflict, "The terminal inventory changed. Check running work again.");
        return await stop({ ws, id });
      } else if (req.command.op === "owner") {
        if (terretPid && terretPid !== req.command.pid && !isProcessAlive(terretPid)) return void stop();
        terretPid = req.command.pid;
      } else {
        result = await host.execute(req.command);
      }
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ id, result }));
    } catch (err) {
      if (id === undefined) return ws.close(1002, "Invalid worker request");
      const error = err instanceof RpcError ? err : new RpcError(ErrorCode.InternalError, err instanceof Error ? err.message : String(err));
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ id, error: error.toObject() }));
    }
  });
});

await new Promise<void>((resolve, reject) => {
  http.once("error", reject);
  http.listen(pipe, resolve);
});
const file = workerPath(dataDir);
const endpoint: WorkerEndpoint = { pid: process.pid, pipe, token };
writeFileSync(file + ".tmp", JSON.stringify(endpoint), { mode: 0o600 });
renameSync(file + ".tmp", file);
checkIdle();
for (const signal of ["SIGINT", "SIGTERM", "SIGBREAK"] as const) process.on(signal, () => void stop());
