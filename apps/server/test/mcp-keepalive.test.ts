import { Agent, request } from "node:http";
import { afterEach, expect, it } from "vitest";
import { TerretMcpServer } from "../src/session-mcp.ts";

let server: TerretMcpServer | undefined;
afterEach(async () => { await server?.close(); server = undefined; });

/** One request over the shared agent; resolves with the status and the socket it used. */
function get(url: URL, agent: Agent): Promise<{ status: number; socket: object }> {
  return new Promise((resolve, reject) => {
    const req = request(url, { agent, method: "GET" }, (res) => {
      res.resume();
      res.on("end", () => resolve({ status: res.statusCode ?? 0, socket: req.socket! }));
    });
    req.on("error", reject);
    req.end();
  });
}

// Node used to drop idle keep-alive sockets after 5 s while
// Codex's HTTP client kept reusing them, so a call after a pause failed to send.
// Node adds a grace period to its 5 s keepAliveTimeout, so wait 8 s (the live failure came after 17 s).
it("keeps an idle keep-alive connection open after eight seconds", async () => {
  server = new TerretMcpServer(() => ({ toolTransport: "http" }));
  await server.start();
  const http = (server as unknown as { http: import("node:http").Server }).http;
  const { port } = http.address() as import("node:net").AddressInfo;
  const url = new URL(`http://127.0.0.1:${port}/terret/mcp`);
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  try {
    const first = await get(url, agent);
    await new Promise((r) => setTimeout(r, 8_000));
    const second = await get(url, agent);
    expect(second.status).toBe(first.status);
    expect(second.socket).toBe(first.socket);
  } finally {
    agent.destroy();
  }
}, 20_000);
