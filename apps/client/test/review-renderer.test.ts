import { harnessInfo } from "./harness-fixture.ts";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import electron from "electron";
import { build } from "vite";
import { mermaidFrame } from "../mermaid-frame.ts";
import { ClaudeHarness } from "../../../packages/harness-claude/src/harness.ts";
import { fakeQueryFactory } from "../../../packages/harness-claude/test/fake-query.ts";
import { toolItem } from "../../../packages/harness-claude/src/mapping.ts";
import { beforeAll, expect, it } from "vitest";

let results: Record<string, string | null>;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "terret-review-renderer-"));
  try {
    const script = fileURLToPath(new URL("./review-renderer.tsx", import.meta.url));
    await build({ configFile: false, cacheDir: join(dir, "cache"), logLevel: "error", plugins: [mermaidFrame()],
      define: { "process.env.NODE_ENV": '"production"' }, oxc: { jsx: { runtime: "automatic", development: false } },
      build: { outDir: dir, emptyOutDir: false,
        lib: { entry: script, name: "TerretReview", formats: ["es"], fileName: () => "renderer.js", cssFileName: "renderer" } } });
    await writeFile(join(dir, "index.html"),
      '<html data-theme="light"><meta charset="utf-8"><link rel="stylesheet" href="renderer.css"><div id="root"></div><script type="module" src="renderer.js"></script>');
    await writeFile(join(dir, "keys.cjs"), `
      const { contextBridge, ipcRenderer } = require("electron");
      contextBridge.exposeInMainWorld("pressKey", key => ipcRenderer.invoke("review-key", key));
    `);
    const probe = `(async () => {
      const policy = document.querySelector('meta[http-equiv="Content-Security-Policy"]').content;
      const violation = new Promise(resolve => {
        window.addEventListener("securitypolicyviolation", event => resolve(event.effectiveDirective), { once: true });
        setTimeout(() => resolve("missing"), 200);
      });
      const lookup = fetch("data:text/plain,diagram").then(() => "allowed", () => "blocked");
      let parentBlocked = false;
      try { void window.parent.terret; } catch { parentBlocked = true; }
      return [origin, typeof window.terret, typeof window.pressKey, parentBlocked, await lookup, await violation, policy.includes("default-src 'none'")];
    })()`;
    await writeFile(join(dir, "run.cjs"), `
      const { app, BrowserWindow, ipcMain } = require("electron");
      const { writeFileSync } = require("node:fs");
      const { join } = require("node:path");
      const report = value => writeFileSync(join(__dirname, "result.json"), JSON.stringify(value));
      app.setPath("userData", join(__dirname, "profile"));
      app.disableHardwareAcceleration();
      app.commandLine.appendSwitch("disable-background-networking");
      app.whenReady().then(async () => {
        const win = new BrowserWindow({ width: 760, height: 520, useContentSize: true, show: false,
          webPreferences: { preload: join(__dirname, "keys.cjs"), backgroundThrottling: false, offscreen: true } });
        await win.loadFile(join(__dirname, "index.html"));
        win.webContents.debugger.attach("1.3");
        await win.webContents.debugger.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: true });
        ipcMain.handle("review-key", async (_event, key) => {
          const code = { Tab: 9, Enter: 13, Escape: 27 }[key];
          if (!code) throw new Error("Unexpected key");
          for (const type of ["keyDown", "keyUp"]) {
            await win.webContents.debugger.sendCommand("Input.dispatchKeyEvent", { type, key, code: key, windowsVirtualKeyCode: code,
              text: key === "Enter" && type === "keyDown" ? String.fromCharCode(13) : "" });
          }
        });
        const results = await win.webContents.executeJavaScript(${JSON.stringify("window.runReview(" + JSON.stringify(
          toolItem("cmd", "turn", "Bash", { command: "printf hello", timeout: 1500 }, 1)) + ", " + JSON.stringify(harnessInfo) + ")")}, true);
        try {
          if (await win.webContents.executeJavaScript("typeof window.pressKey") !== "function") throw new Error("Parent preload missing");
          const frame = win.webContents.mainFrame.framesInSubtree.find(frame => frame.url.endsWith("/mermaid-frame.html"));
          if (!frame) throw new Error("Mermaid runtime frame missing");
          const result = await frame.executeJavaScript(${JSON.stringify(probe)});
          if (JSON.stringify(result) !== JSON.stringify(["null", "undefined", "undefined", true, "blocked", "connect-src", true])) throw new Error(JSON.stringify(result));
          results.mermaidIsolation = null;
        } catch (err) { results.mermaidIsolation = String(err); }
        await win.webContents.debugger.sendCommand("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
        try { await win.webContents.executeJavaScript("window.systemReferenceJump()", true); results.systemMotion = null; }
        catch (err) { results.systemMotion = String(err); }
        await win.webContents.debugger.sendCommand("Emulation.setDeviceMetricsOverride", { width: 1600, height: 1000, deviceScaleFactor: 1, mobile: false });
        await win.webContents.debugger.sendCommand("Emulation.setEmulatedMedia", { features: [{ name: "forced-colors", value: "active" }] });
        try { await win.webContents.executeJavaScript("window.contrastLayout()", true); results.contrastLayout = null; }
        catch (err) { results.contrastLayout = String(err); }
        report(results);
        app.exit(0);
      }).catch(err => { report({ setup: String(err) }); app.exit(1); });
    `);
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    try {
      await promisify(execFile)(electron as unknown as string, [join(dir, "run.cjs")], { env, windowsHide: true, timeout: 60_000 });
    } catch (err) {
      const report = await readFile(join(dir, "result.json"), "utf8").catch(() => "");
      const reason = (err as { killed?: boolean }).killed ? "Electron was stopped after 60 seconds." : String(err);
      throw new Error(report ? `${reason}\n${report}` : reason);
    }
    results = JSON.parse(await readFile(join(dir, "result.json"), "utf8"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 90_000);

it.each([
  "HTML export preserves formatted messages without active or remote content",
  "shared notes can be edited without native files and proposals require approval",
  "project files restore keyboard selection and scripts require an explicit save",
  "Git actions display the reviewed destination and require confirmation",
  "approval buttons preserve the offered option IDs",
  "approval and question failures stay visible with their input intact",
  "the visible delegated request is announced even after another command approval",
  "command menus name and focus an item, fit the window and let Tab leave",
  "collapsed prompts remove hidden controls and restore the disclosure focus",
  "revision refresh keeps the selection and does not fetch an obsolete patch",
  "context usage never borrows the previous session's reading",
  "team restore preserves selected files while a new turn runs",
  "both MCP views share status and open actions in the server inspector",
  "contrastLayout",
  "F6 cycles visible panes in both directions from text and terminal controls",
  "MCP server editor keeps partial results, retries only failures and restores focus",
  "destructive confirmations default to Cancel and restore invoking focus",
  "CLI updates confirm new work, restore focus and leave manual checks available",
  "native sheets trap focus and preserve the original invoker when dismissed",
  "label, accent text and focus meet contrast in the window and prompt bubbles",
  "reattaching a finished update terminal leaves readiness checks to the server",
  "keyboard terminal activation keeps the tab focused and Tab then reaches xterm",
  "opening a browser attachment reports a bridge error and is retryable",
  "custom themes preview, refuse unreadable colors, save, import and delete",
  "startup keeps the saved theme until settings arrive",
  "accent arrows move selection and leave one swatch in the tab order",
  "harness sections use the registry and reveal account identity only after confirmation",
  "Settings and startup recovery open logs and copy safe diagnostics",
  "screens keep the sidebar menus and hand focus back to a new chat",
  "closing onboarding focuses the composer",
  "new workspace folders need trust and worktree handoff uses the existing project",
  "new chat retains focus through its probe and cancels on navigation",
  "workspace load errors retry the initial lists from the loading view",
  "rechecking Git reloads the selected repository",
  "Settings waits for the saved installation before opening its terminal",
  "prompt history walks, searches and restores the draft for both CLIs",
  "prompt history clears its read error after retry",
  "Ctrl+K opens a matching message in conversation find",
  "conversation search reports text failures and keeps local matches",
  "composer suggestions keep focus and Escape dismisses the active list",
  "a pending attachment belongs to the session that started it",
  "switching chats clears the composer sheets and unavailable reads",
  "an unavailable steer shortcut leaves send as a separate action",
  "a late older page stays with the schedule that requested it",
  "settings commit on blur and reject invalid retention",
  "Vim editing and undo use the shared composer for both CLIs",
  "external edits preserve chips and ask before replacing concurrently typed text",
  "reuse commands and side questions stay out of the main transcript",
  "sent attachments open a keyboard reachable preview",
  "a selection in an earlier reply can be quoted with a reply by keyboard",
  "a checked model retries the parked Fast setting",
  "Copy includes Codex MCP arguments",
  "streaming tool input can be expanded in a narrow row",
  "only eligible files receive checkboxes and committed comments retire",
  "Before lines open mapped working lines and tool filenames use the link style",
  "editor selection lists installed editors and keeps a saved one that is missing",
  "reply citations open the session file at the cited line and hand it to the editor",
  "empty list markers match whole-document Markdown",
  "an open draft drops its stale permission until the project read finishes",
  "a new worktree draft leaves the original checkout's permissions behind",
  "a draft can leave inherited Plan before launch",
  "inherited permissions use the CLI fallback in the composer and More",
  "selecting a checked Default row follows the next CLI default",
  "a checked team Default row clears a matching pin",
  "Default shows the credit requirement even when usable",
  "unconfirmed credit-gated validation leaves Send and Create available",
  "an unusable draft model shows the CLI error and blocks Send",
  "a rejected team member model blocks creation until changed",
  "team creation retains a suspended effort",
  "validation parks the latest effort and restores it",
  "unlisted inherited effort has a keyboard reachable header reset",
  "keyboard search highlights its active option while focused",
  "the shared card copies the command once with the remaining parameters",
  "compact effort bars retain the effective accessible name",
  "streamed and settled list continuations match whole-document Markdown",
  "visible Mermaid fences render after closing and invalid diagrams keep their source",
  "mermaidIsolation",
  "find and the rail navigate unloaded and unmounted messages",
  "the transcript opens at the end, keeps the reader's place and navigates",
  "navigation opens folded steps and child history keeps the reader's row",
  "collapse holds the clicked line and scrolling up keeps follow paused",
  "a rejected first goal stays editable and retries on its created session",
  "goal entry points respect a pending model and allow signed-out local clear",
  "usage limits explain the queue and offer Resume only after a manual reset",
  "agent setup keeps the draft and shows only the actions for the current problem",
  "catalog and model errors retry in place without committing a failed choice",
  "a closed team chip shows configured effort before and after changing model",
  "team suggestion Review preloads the sheet and waits for Create team",
  "keyboard Dismiss returns to the composer and announces the team suggestion dismissal",
  "a fresh Claude draft reads the resolved default before opening the picker",
  "message reference respects application reduced motion",
  "Activity focuses the selected pin in General",
  "team permissions show context and open the specific request in chat",
  "unconfirmed team messages offer a single explicit resend",
  "the Action Center opens agents and tasks in the panel and walks the board by keyboard",
  "Escape discards a changed hex color while Enter and blur commit",
  "systemMotion",
  "a refreshed diff clears the selection and narrow Changes restores the file row",
  "a Changes target is scoped to its conversation",
  "existing goal objective and budget edits submit independently",
  "MCP configuration refreshes both views and failed reconnect stops polling",
  "choice popup hover leaves keyboard selection on the named choice and Tab dismisses",
  "guardian retry keeps the confirmation available after a failure",
  "the plan Copy action sends the exact Markdown to the clipboard",
  "a turn's work opens and closes in place and keeps focus",
  "streamed replies reveal a burst over several frames without remounting",
  "code and reply actions preserve the source and block dimensions",
  "effort slides its thumb while keyboard selection and popup focus update immediately",
  "title uses the free strip before truncating and starts beside its harness mark",
  "the live indicator starts on the transcript text edge",
  "reading just above the end keeps the completed work expanded",
  "a running turn gets its work header when it finishes",
  "a step keeps focus when late turn changes add the changes card",
  "reconnect keeps an older row at its reading offset with fresh contents",
  "Tab and Enter retain paging focus until the first newly loaded row",
  "empty child rows take no space",
  "delivery and code choices stay independent and survive reopening the chat",
  "inline actions match deliveries and a native final answer",
  "subagents open their own transcript and expose only available Stop targets",
  "Stop delegated work targets the children and individual Stop targets the child chat",
  "delegated chats nest under their parent row, collapsed until opened or selected",
  "a delegated chat's start and result are rows that open the chat",
  "the right panel resizes from its edge and a double-click restores the default",
  "checkpoints list changed turns newest first and lead to their changes and restore",
  "usage opens on the chat it came from and narrows by agent and period",
  "a site request can be answered from chat without opening the browser first",
  "browser tabs keep the selected page in view and the address field focused",
  "panel tabs switch, expand over the conversation and fall back when their feature goes away",
  "child history loads on expansion",
  "a held team member keeps one paused notice while the chat updates",
  "prompt actions use the original Markdown input",
  "sidebar and title share one session menu and return focus to their opener",
  "Delete stays highlighted when delayed history adds Open in CLI for either harness",
  "opening row actions preserves denial feedback and the chosen request",
  "native-only action imports yield to Ctrl+K, Escape, and outside clicks",
  "an incoming default-deny approval keeps focus in either session menu",
  "delayed archive clears only its own selected session",
  "a failed rename keeps its text and target for retry",
  "archived members can Restore and sessions with required team checkpoints cannot Delete",
  "opening a stopped chat acknowledges only its own badge",
  "a synced approval row uses its session ID and keeps its attention badge",
  "CLI logos keep their colors across themes and Harness colors settings",
  "running subagent counts fit beside the CLI logo and working status on either CLI",
  "session actions use the target chat palette from either anchor",
  "same-title conversation results describe their CLI on keyboard focus",
  "no-folder row tooltips redact the home directory",
  "Escape on Output style returns to the session menu entry",
  "the Codex composer offers Goal before the first model prompt",
  "picker switches reported CLIs at a fixed height and locks existing sessions",
  "large model catalogs group providers and scroll only the choices",
  "last reply forks at its turn boundary from the copy icon row",
  "only Changes offers Review when the session catalog supports it",
  "ACP settings test an unsaved command and keep its ID through edits and disabling",
  "a late session catalog adds commands and agent options without a model picker",
  "adjacent effort sublabels fit inside seven stops at minimum size",
])("%s in a mounted renderer", name => {
  expect(results[name]).toBeNull();
});

it("applies the mounted effort header reset to a running Claude member", async () => {
  expect(results["member reset click"]).toBeNull();
  const patch = JSON.parse(results.memberResetPatch!);
  expect(patch).toMatchObject({ effort: null });
  const sdk = fakeQueryFactory();
  const harness = new ClaudeHarness({ log() {} }, { executable: process.execPath,
    query: args => {
      const q = sdk.factory(args);
      sdk.last().reportedSettings = { applied: { model: "Old", effort: args.options.effort ?? "custom" } };
      return q;
    } });
  const session = await harness.createSession({ cwd: "C:/fixture", role: "teamMember", mode: "ask", effort: "high" });
  try {
    const live = sdk.last();
    expect(await session.updateSettings(patch)).toMatchObject({ effort: null });
    expect(live.calls).toContainEqual({ method: "applyFlagSettings", args: [{ effortLevel: "custom" }] });
  } finally { await session.close(); await harness.dispose(); }
});
