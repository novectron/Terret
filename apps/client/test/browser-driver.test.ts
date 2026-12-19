import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import electron from "electron";
import { expect, it } from "vitest";

it("uses the rendered controls, refuses a replacement and preserves a manual sign-in", async () => {
  const dir = await mkdtemp(join(tmpdir(), "terret-browser-"));
  try {
    await build({ entryPoints: [fileURLToPath(new URL("../src/main/browser/driver.ts", import.meta.url))],
      bundle: true, platform: "node", external: ["electron"], outfile: join(dir, "driver.cjs") });
    await writeFile(join(dir, "index.html"), `<!doctype html>
      <label>Email<input type="email"></label><button onclick="save()"><span>Save changes</span></button>
      <output></output><script>
      const output = document.querySelector("output");
      function save() {
        if (!localStorage.signedIn) output.textContent = document.querySelector("input").validity.valid ? "Sign in" : "Invalid address";
        else { localStorage.saved = "Setting saved"; output.textContent = localStorage.saved; }
      }
      output.textContent = localStorage.saved || "";
      </script>`);
    await writeFile(join(dir, "run.cjs"), `
      const { app, BrowserWindow, WebContentsView } = require("electron");
      const { writeFileSync } = require("node:fs");
      const { join } = require("node:path");
      const { pageDriver } = require("./driver.cjs");
      app.setPath("userData", join(__dirname, "profile"));
      app.disableHardwareAcceleration();
      const report = data => writeFileSync(join(__dirname, "result.json"), JSON.stringify(data));
      app.whenReady().then(async () => {
        const owner = new BrowserWindow({ show: false, opacity: 0.01, width: 820, height: 540 });
        owner.showInactive();
        const view = new WebContentsView({ webPreferences: { sandbox: true, backgroundThrottling: false } });
        owner.contentView.addChildView(view);
        view.setBounds({ x: 0, y: 0, width: 640, height: 450 });
        const wc = view.webContents;
        const load = async () => {
          const stopped = require("node:events").once(wc, "did-stop-loading");
          await wc.loadFile(join(__dirname, "index.html"));
          await stopped;
        };
        await load();
        const driver = pageDriver(wc);
        const controls = { signal: new AbortController().signal, check() {}, allowed: () => true, confirm: async () => true };
        const run = (op, args = {}) => driver.run({ op, args }, controls);
        const read = async () => (await run("snapshot")).text;
        const get = (s, role) => s.split("\\n").find(line => line.includes(" " + role + " "))?.split(" ")[0];
        const first = await read();
        const email = get(first, "textbox");
        const fill = await run("type", { ref: email, text: "invalid" });
        const click = await run("click", { ref: get(first, "button") });
        const invalid = await read();
        const button = get(invalid, "button");
        controls.confirm = async () => {
          await wc.executeJavaScript("const b = document.querySelector('button'); b.replaceWith(b.cloneNode(true)); void 0");
          return true;
        };
        const replaced = await run("click", { ref: button });
        driver.detach();
        await wc.executeJavaScript("localStorage.signedIn = 'true'; void 0");
        controls.confirm = async () => true;
        const old = await run("click", { ref: button });
        const result = await run("click", { ref: get(await read(), "button") });
        await load();
        const final = await read();
        report({ fill, click, invalid, replaced, old, result, final });
        app.exit();
      }).catch(e => { report({ error: e.message, line: e.stack.split("run.cjs:").at(-1).split(")")[0].slice(0,8) }); app.exit(); });
    `);
    await promisify(execFile)(electron as unknown as string, [join(dir, "run.cjs")], { timeout: 35_000, windowsHide: true });
    const result = JSON.parse(await readFile(join(dir, "result.json"), "utf8"));
    expect(result).toMatchObject({ invalid: expect.stringContaining("Invalid address"), replaced: { error: true },
      old: { error: true }, final: expect.stringContaining("Setting saved") });
  } finally { await rm(dir, { recursive: true, force: true, maxRetries: 4 }); }
});
