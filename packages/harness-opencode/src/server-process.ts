import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { ClientError, OpenCode } from "@opencode/client";
import { killProcessTree, trackCli } from "@terret/platform";

export class UnsupportedVersion extends Error {
  readonly version: string;
  constructor(version: string) {
    super("OpenCode 2 is required.");
    this.version = version;
  }
}

export async function cliVersion(executable: string, args: string[] = []) {
  const { stdout } = await promisify(execFile)(executable, [...args, "--version"], {
    windowsHide: true, timeout: 5000, cwd: homedir(),
  });
  return stdout.trim().replace(/^opencode v?/, "") || null;
}

function port() {
  return new Promise<number>((resolve, reject) => {
    const socket = createServer();
    socket.once("error", reject);
    socket.listen(0, "127.0.0.1", () => {
      const address = socket.address();
      socket.close(() => {
        if (address && typeof address === "object") resolve(address.port);
        else reject(new Error("Could not allocate a local OpenCode port."));
      });
    });
  });
}

export type Server = Awaited<ReturnType<typeof startServer>>;

export async function startServer(executable: string, args: string[], env?: NodeJS.ProcessEnv, timeout = 15000) {
  if (args.some(arg => /^--(?:hostname|port|mdns)(?:=|$)/i.test(arg)))
    throw new Error("Terret manages the OpenCode server address.");
  const address = await port();
  const password = randomBytes(32).toString("base64url");
  const child = spawn(executable, [...args, "serve", "--hostname=127.0.0.1", "--port=" + address], {
    cwd: homedir(), windowsHide: true, stdio: "ignore",
    env: { ...process.env, ...env, OPENCODE_SERVER_PASSWORD: undefined, OPENCODE_PASSWORD: password },
  });
  trackCli(child);
  const lifetime = new AbortController();
  const exited = new Promise<void>(resolve => {
    const done = () => { lifetime.abort(); resolve(); };
    child.once("error", done);
    child.once("exit", done);
  });
  let closing: Promise<void> | undefined;
  function close() {
    return closing ??= (async () => {
      if (lifetime.signal.aborted) return;
      lifetime.abort();
      killProcessTree(child.pid);
      const fallback = setTimeout(() => child.kill(), 500);
      try { await exited; } finally { clearTimeout(fallback); }
    })();
  }
  const api = OpenCode.make({
    baseUrl: "http://127.0.0.1:" + address,
    headers: { Authorization: "Basic " + Buffer.from("opencode:" + password).toString("base64") },
    fetch: (url, init) => {
      const signals = [lifetime.signal];
      if (init?.signal) signals.push(init.signal);
      if (!String(url).includes("/api/event")) signals.push(AbortSignal.timeout(30000));
      return fetch(url, { ...init, redirect: "error", signal: AbortSignal.any(signals) });
    },
  });
  const signal = AbortSignal.timeout(timeout);
  try {
    while (!signal.aborted && !lifetime.signal.aborted) {
      try {
        const info = await api.server.info({ signal });
        if (!/^2\./.test(info.version)) throw new UnsupportedVersion(info.version);
        return { api, close, exited, signal: lifetime.signal, version: info.version };
      } catch (error) {
        // /info answers 503 while the private server is still starting.
        if (!(error instanceof ClientError && (error.reason === "Transport" || error.message === "UnexpectedStatus: 503"))) throw error;
        await sleep(80);
      }
    }
    throw new Error(signal.aborted ? "OpenCode server timed out." : "OpenCode exited before startup.");
  } catch (error) {
    await close();
    throw error;
  }
}
