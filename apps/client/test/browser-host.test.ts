import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { build } from "esbuild";
import electron from "electron";
import { expect, it } from "vitest";

it("asks before the first visit and each cross-origin redirect, then resumes the same tab", async () => {
  const dir = await mkdtemp(join(tmpdir(), "terret-browser-host-"));
  try {
    await build({ entryPoints: [fileURLToPath(new URL("../src/main/browser/host.ts", import.meta.url))],
      bundle: true, platform: "node", external: ["electron"], outfile: join(dir, "host.cjs") });
    await writeFile(join(dir, "run.cjs"), `
      const { app, BrowserWindow } = require("electron");
      const { createServer } = require("node:http");
      const { writeFileSync } = require("node:fs");
      const { join } = require("node:path");
      const { createBrowserHost } = require("./host.cjs");
      app.setPath("userData", join(__dirname, "profile"));
      app.disableHardwareAcceleration();
      const steps = [];
      function finish(result) {
        writeFileSync(join(__dirname, "result.json"), JSON.stringify({ steps, result }));
        app.exit();
      }
      async function site(name, redirect) {
        const server = createServer((req, res) => {
          if (req.url === "/favicon.ico") return res.writeHead(404).end();
          steps.push(name);
          if (redirect) res.writeHead(302, { location: redirect + "/page" }).end();
          else res.end("<title>Example</title><h1>Ready</h1>");
        });
        await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
        return "http://127.0.0.1:" + server.address().port;
      }
      app.whenReady().then(async () => {
        const last = await site("destination");
        const first = await site("start", last);
        const win = new BrowserWindow({ show: false });
        const host = createBrowserHost(async () => {}, async () => 0);
        host.attach(win);
        const grant = crypto.randomUUID(), sessionId = "one";
        const events = {};
        let snapshot = false;
        host.connect({ state: "open", onState() {}, on: (name, cb) => events[name] = cb,
          async request(method, params) {
            if (method === "browser.reply") {
              if (snapshot || params.result.error) return finish(params.result);
              snapshot = true;
              const { tabId } = JSON.parse(params.result.text);
              call({ op: "snapshot", args: { tabId } });
            }
            return { accepted: true };
          }
        });
        function call(operation, initial) {
          events["browser.request"]({ sessionId, grant, operation, initial, requestId: crypto.randomUUID(), expires: Date.now() + 15000 });
        }
        const send = win.webContents.send.bind(win.webContents);
        win.webContents.send = (channel, state) => {
          if (state?.pending) {
            const { requestId, origin } = state.pending;
            steps.push(origin === first ? "approve start" : origin === last ? "approve destination" : "unexpected");
            setImmediate(() => host.answer(sessionId, { type: "answer", requestId, allow: true }));
          }
          return send(channel, state);
        };
        call({ op: "tabs", args: { action: "new", url: first + "/start" } }, true);
      }).catch(() => finish({ error: true }));
    `);
    await promisify(execFile)(electron as unknown as string, [join(dir, "run.cjs")], { timeout: 30_000, windowsHide: true });
    expect(JSON.parse(await readFile(join(dir, "result.json"), "utf8"))).toMatchObject({
      steps: ["approve start", "start", "approve destination", "destination"],
      result: { text: expect.stringContaining("heading Ready") },
    });
  } finally { await rm(dir, { recursive: true, force: true, maxRetries: 4 }); }
});
