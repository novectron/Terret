import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { build } from "esbuild";
import electron from "electron";
import { expect, it } from "vitest";

it("checks point targets and drag destinations on the live page, including in a background tab", async () => {
  const dir = await mkdtemp(join(tmpdir(), "terret-actions-"));
  try {
    await build({ entryPoints: [fileURLToPath(new URL("../src/main/browser/driver.ts", import.meta.url))],
      bundle: true, platform: "node", external: ["electron"], outfile: join(dir, "driver.cjs") });
    await writeFile(join(dir, "fixture.html"), `<!doctype html>
      <style>body{margin:0}button,canvas,label{display:block;width:120px;height:50px}#to{margin-left:200px}</style>
      <canvas></canvas><button id="from" draggable="true">Item</button><button id="to">Destination</button>
      <label for="secret">Private</label><input id="secret" type="password"><output></output>
      <script>
        const canvas = document.querySelector('canvas');
        window.events = { hits: 0, moves: 0, drops: 0 };
        canvas.onclick = () => events.hits++;
        canvas.onmouseenter = () => events.hovered = true;
        from.ondragstart = e => e.dataTransfer.setData("text/plain", "item");
        to.ondragover = e => e.preventDefault();
        to.ondrop = e => { e.preventDefault(); events.drops++; events.item = e.dataTransfer.getData("text/plain"); };
        document.onpointermove = e => { if (e.buttons) events.moves++; };
        to.onpointerup = () => events.released = true;
        fetch("/data").then(r => r.text()).then(() => {
          document.querySelector("output").textContent = "Loading";
          setTimeout(() => document.querySelector("output").textContent = "Completed", 90);
        });
      </script>`);
    await writeFile(join(dir, "run.cjs"), `
      const { app, BrowserWindow, WebContentsView } = require("electron");
      const { writeFileSync, readFileSync } = require("node:fs");
      const { join } = require("node:path");
      const { pageDriver } = require("./driver.cjs");
      app.setPath("userData", join(__dirname, "profile"));
      app.disableHardwareAcceleration();
      const report = data => writeFileSync(join(__dirname, "result.json"), JSON.stringify(data));
      app.whenReady().then(async () => {
        const server = require("node:http").createServer((req, res) => {
          if (req.url === "/data") return setTimeout(() => res.end("done"), 420);
          res.setHeader("Content-Type", "text/html");
          res.end(readFileSync(join(__dirname, "fixture.html")));
        });
        await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
        const url = "http://127.0.0.1:" + server.address().port;
        const owner = new BrowserWindow({ show: false, opacity: 0.01, width: 800, height: 520 });
        owner.showInactive();
        const view = new WebContentsView({ webPreferences: { sandbox: true, backgroundThrottling: false, navigateOnDragDrop: false } });
        view.setBounds({ x: 0, y: 0, width: 640, height: 450 });
        owner.contentView.addChildView(view);
        const wc = view.webContents, evaluate = code => wc.executeJavaScript(code);
        const driver = pageDriver(wc, () => undefined);
        const controls = { signal: new AbortController().signal, check() {}, allowed: s => new URL(s).origin === url, confirm: async () => true };
        let step = "navigate";
        setTimeout(() => { report({ timeout: step }); app.exit(); }, 42000);
        const run = (op, args) => { step = op; return driver.run({ op, args }, controls); };
        const settled = await driver.navigate(url, controls);
        const loaded = await evaluate("document.querySelector('output').textContent");
        const found = await run("find", { label: "item", role: "button" });
        const ref = found.text.split("\\n").find(line => line.includes("button Item")).split(" ")[0];
        await run("hover", { ref });
        const blocked = await run("click", { x: 25, y: 175 });
        const edge = await run("click", { x: 640, y: 10 });
        const point = { x: 20, y: 25 };
        await run("hover", point);
        controls.confirm = async () => false;
        const denied = await run("click", point);
        controls.confirm = async () => true;
        await run("click", point);
        controls.confirm = async () => {
          await evaluate("const overlay=document.createElement('button');overlay.style.cssText='position:fixed;inset:0';document.body.append(overlay);true");
          return true;
        };
        const covered = await run("click", point);
        await evaluate("overlay.remove(); document.querySelector('#secret').remove(); true");
        controls.confirm = async () => true;
        const shot = await run("screenshot", {});
        const screenshotId = shot.text.split("screenshotId: ")[1];
        await run("click", { ...point, screenshotId });
        await evaluate("canvas.style.background='green'");
        const stale = await run("click", { ...point, screenshotId });
        await evaluate("const ticker=setInterval(()=>document.querySelector('output').textContent=Date.now(), 50); true");
        const busy = await run("find", { role: "button" });
        await evaluate("clearInterval(ticker)");
        const snapshot = (await run("snapshot", {})).text.split("\\n");
        const button = name => snapshot.find(line => line.includes("button " + name)).split(" ")[0];
        const html = await run("drag", { ref: button("Item"), to: button("Destination") });
        await evaluate("from.draggable=false");
        view.setBounds({ x: -641, y: 0, width: 640, height: 450 });
        const coords = { x: 30, y: 70, toX: 240, toY: 120 };
        const pointer = await run("drag", coords);
        view.setBounds({ x: 0, y: 0, width: 640, height: 450 });
        await evaluate("from.onpointerdown=()=>to.replaceWith(to.cloneNode(true)); true");
        const changed = await run("drag", coords);
        const events = await evaluate("window.events");
        report({ settled, loaded, busy, blocked, edge, denied, covered, stale, html, pointer, events, changed, screenshotId });
        driver.detach();
        app.exit();
      }).catch(e => { report({ error: e.message.split("\\n")[0].slice(0, 90) }); app.exit(); });
    `);
    await promisify(execFile)(electron as unknown as string, [join(dir, "run.cjs")], { timeout: 50_000, windowsHide: true });
    const result = JSON.parse(await readFile(join(dir, "result.json"), "utf8"));
    expect(result).toMatchObject({ settled: true, loaded: "Completed", screenshotId: expect.any(String),
      busy: { text: expect.stringContaining("still changing") },
      blocked: { error: true, text: expect.stringContaining("take over") }, edge: { error: true }, denied: { error: true },
      covered: { error: true }, stale: { error: true }, changed: { error: true },
      events: { hits: 2, hovered: true, drops: 1, item: "item", released: true } });
    expect(result.events.moves).toBeGreaterThanOrEqual(8);
    expect(result.html.error || result.pointer.error).toBeFalsy();
  } finally { await rm(dir, { recursive: true, force: true, maxRetries: 4 }); }
});
