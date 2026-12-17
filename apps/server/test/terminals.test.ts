import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Harness } from "@terret/harness-api";
import { ClaudeHarness } from "../../../packages/harness-claude/src/harness.ts";
import { CodexHarness } from "../../../packages/harness-codex/src/harness.ts";
import { fakeQueryFactory } from "../../../packages/harness-claude/test/fake-query.ts";
import { FakeCodex } from "../../../packages/harness-codex/test/fake-codex.ts";
import { FakeHarness } from "./fake-harness.ts";
import { COMMAND_OUTPUT_LIMIT } from "../src/terminal-processes.ts";
import { TerretClient } from "@terret/client-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TerretServer } from "../src/server.ts";
import { toPowerShell } from "@terret/platform";
import { stopTestServer } from "./terminal-cleanup.ts";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function start(harnesses?: Harness[]) {
  const dataDir = mkdtempSync(join(tmpdir(), "mgr-term-"));
  const server = new TerretServer({ dataDir, ephemeral: true, harnesses });
  await server.start();
  const connect = async () => {
    const client = new TerretClient({ url: `ws://127.0.0.1:${server.port}`, token: server.token, client: { kind: "test", name: "t" } });
    await client.connect();
    cleanups.push(() => client.close());
    return client;
  };
  cleanups.push(async () => {
    await stopTestServer(server, dataDir);
    rmSync(dataDir, { recursive: true, force: true });
  });
  return { server, connect, dataDir };
}

describe("terminals", () => {
  it("starts a saved project script once and reattaches after exit without replaying it", async () => {
    const { connect, dataDir } = await start();
    const client = await connect();
    const { id: projectId } = await client.request("project.add", { path: dataDir });
    const scripts = { dev: "Write-Output 'custom script'; Start-Sleep -Seconds 2; exit 9" };
    await client.request("project.setScripts", { projectId, scripts });
    expect((await client.request("project.scripts", { projectId })).saved).toEqual(scripts);
    const launch = { purpose: "script" as const, projectId, name: "dev" as const };
    const request = { key: "a", cwd: "ignored", cols: 80, rows: 24, launch };
    await expect(client.request("terminal.open", { ...request, command: ["other"] })).rejects.toThrow(/Invalid params/);
    const exited = new Promise<number>(resolve => client.on("terminal.exit", e => resolve(e.exitCode)));
    const first = await client.request("terminal.open", { ...request, launchId: "first" });
    expect(first.script?.cwd).toBe(realpathSync.native(dataDir));
    expect((await client.request("terminal.open", { ...request, launchId: "second" })).terminalId).toBe(first.terminalId);
    expect(await exited).toBe(9);
    expect(await client.request("terminal.open", { ...first.script!, cols: 80, rows: 24, attachOnly: true, attachId: first.terminalId }))
      .toMatchObject({ exitCode: 9, terminalId: first.terminalId, buffer: expect.stringContaining("custom script") });
  });

  it("revalidates updates, rejects concurrent launches and inspects locally on exit regardless of the exit code", async () => {
    const install = { path: process.execPath, version: "1.0.0", route: "self" as const,
      action: { command: [process.execPath, "-e", "setTimeout(() => process.exit(2), 2000)"] } };
    const harness = Object.assign(new FakeHarness("demo"), { updates: { probe: async () => install } });
    const { connect, dataDir } = await start([harness]);
    const a = await connect(), b = await connect();
    const { path, version, selection } = await a.request("updates.preflight", { target: harness.id });
    const launch = { purpose: "update" as const, owner: { harness: harness.id }, version, path, selection, confirmed: [] };
    const request = { key: "update:demo", cwd: dataDir, cols: 80, rows: 24, launch };
    await expect(a.request("terminal.open", { ...request, command: ["other"] })).rejects.toThrow(/Invalid params/);
    await expect(a.request("terminal.open", { ...request, launch: { ...launch, version: "old" } })).rejects.toThrow(/changed/);
    const done = new Promise<void>(resolve => b.on("harness.changed", e => { if (e.harness === harness.id && !e.cliChanged) resolve(); }));
    await a.request("terminal.open", request);
    await expect(b.request("terminal.open", { ...request, key: "other" })).rejects.toThrow(/already running/);
    install.version = "1.1.0";
    await done;
    expect(await b.request("updates.list")).toMatchObject([{ current: "1.1.0", status: "unknown" }]);
  });

  it("runs a shell, streams output, and lets a second client attach with scrollback", async () => {
    const { connect, dataDir } = await start();
    const a = await connect();
    let outA = "";
    a.on("terminal.data", ({ data }) => (outA += data));
    const t = await a.request("terminal.open", { key: "session:x", cwd: dataDir, cols: 100, rows: 30 });
    await a.request("terminal.write", { terminalId: t.terminalId, data: "Write-Output ('mark' + 'er-' + (6*7))\r" });
    await vi.waitFor(() => expect(outA).toContain("marker-42"), { timeout: 20_000 });

    const b = await connect();
    const again = await b.request("terminal.open", { key: "session:x", cwd: dataDir, cols: 100, rows: 30 });
    expect(again.terminalId).toBe(t.terminalId);
    expect(again.buffer).toContain("marker-42");
    await a.request("terminal.close", { terminalId: t.terminalId });
  });

  it("runs a command and reports its exit", async () => {
    const { connect, dataDir } = await start();
    const c = await connect();
    let out = "";
    c.on("terminal.data", ({ data }) => (out += data));
    // A command runs once and the terminal exits with the program's own code.
    const exited = new Promise<number>((r) => c.on("terminal.exit", (e) => r(e.exitCode)));
    const opened = await c.request("terminal.open", { key: "cmd", cwd: dataDir, command: ["cmd.exe", "/c", "echo it's done&& exit 7"], cols: 80, rows: 24 });
    expect(await exited).toBe(7);
    await vi.waitFor(() => expect(out).toContain("it's done"));
    const again = await c.request("terminal.open", { key: "cmd", cwd: dataDir, attachOnly: true, cols: 80, rows: 24 });
    expect(again).toMatchObject({ terminalId: opened.terminalId, exitCode: 7 });
  });

  it("rejects a missing folder", async () => {
    const { connect, dataDir } = await start();
    const c = await connect();
    await expect(c.request("terminal.open", { key: "x", cwd: join(dataDir, "nope"), cols: 80, rows: 24 })).rejects.toMatchObject({ message: /Not a folder/ });
  });

  it("replays each tab independently and closes a hidden tab by key after reload", async () => {
    const { server, connect, dataDir } = await start();
    const client = await connect();
    const params = { cwd: dataDir, cols: 80, rows: 24, launchId: "same-window" };
    const a = await client.request("terminal.open", { ...params, key: "a" });
    const b = await client.request("terminal.open", { ...params, key: "b" });
    await client.request("terminal.write", { terminalId: a.terminalId, data: "Write-Output ('left-' + 123)\r" });
    await client.request("terminal.write", { terminalId: b.terminalId, data: "Write-Output ('right-' + 456)\r" });
    await client.request("terminal.detach", { key: "a" });
    const reload = await connect();
    await vi.waitFor(async () => {
      for (const [key, id, mine, other] of [["a", a.terminalId, "left-123", "right-456"], ["b", b.terminalId, "right-456", "left-123"]] as const) {
        const tab = await reload.request("terminal.open", { ...params, key });
        expect(tab.terminalId).toBe(id);
        expect(tab.buffer).toContain(mine);
        expect(tab.buffer).not.toContain(other);
      }
    }, { timeout: 20_000 });
    const exited = vi.fn();
    reload.on("terminal.exit", exited);
    await reload.request("terminal.closeTab", { key: "a" });
    await vi.waitFor(() => expect(exited).toHaveBeenCalledWith(expect.objectContaining({ terminalId: a.terminalId })));
    expect(server.terminals.active().map(tab => tab.key)).toEqual(["b"]);
    await reload.request("terminal.write", { terminalId: b.terminalId, data: "exit 3\r" });
    await vi.waitFor(() => expect(exited).toHaveBeenCalledWith({ terminalId: b.terminalId, exitCode: 3 }), { timeout: 5000 });
    const finalScreen = await reload.request("terminal.open", { ...params, key: "b" });
    expect(finalScreen).toMatchObject({ terminalId: b.terminalId, exitCode: 3 });
    expect(finalScreen.buffer).toContain("right-456");
    const fresh = await reload.request("terminal.open", { ...params, key: "b", launchId: "explicit-relaunch" });
    expect(fresh.terminalId).not.toBe(b.terminalId);
  });

  it.each(["claude", "codex"])("sends only the command chips selected for each %s prompt and steer", async harness => {
    const sdk = fakeQueryFactory(), rpc = new FakeCodex();
    rpc.on("turn/steer", p => ({ turnId: p.expectedTurnId }));
    const ctx = { log() {} };
    const { connect, dataDir } = await start([
      new ClaudeHarness(ctx, { executable: process.execPath, query: sdk.factory, getSessionInfo: sdk.getSessionInfo, getSessionMessages: sdk.getSessionMessages }),
      new CodexHarness(ctx, { connector: rpc.connector }),
    ]);
    const client = await connect();
    const session = await client.request("session.create", { harness, draft: { mode: "ask" } });
    expect(session.cwd).toContain(dataDir);
    const ref = { sessionId: session.id };
    const command = "(Get-Location).Path; 'x' * 20000; exit 7";
    await client.request("terminal.command.run", { ...ref, command });
    const chip = await vi.waitFor(async () => {
      const state = await client.request("terminal.command.state", ref);
      expect(state.running).toBeNull();
      expect(state.pending).toHaveLength(1);
      return state.pending[0]!;
    }, { timeout: 15_000 });
    const { view } = await client.request("session.subscribe", ref);
    const row = view.items.find(item => item.kind === "tool" && item.title === command);
    expect(row).toMatchObject({ kind: "tool", turnId: null, exitCode: 7, status: "failed" });
    if (row?.kind !== "tool") throw Error("Missing command row");
    expect(row.output).toContain(realpathSync.native(session.cwd));
    expect(row.output).toHaveLength(COMMAND_OUTPUT_LIMIT + "\n[Output truncated]".length);
    expect(row.output).toMatch(/\[Output truncated\]$/);
    expect(chip).toEqual({ id: row.id, command, text: `Terminal command: ${command}\nExit 7\n${row.output}` });
    expect(rpc.calls("turn/start")).toHaveLength(0);
    // Another window finishes a command after the first composer prepared its input.
    const other = await connect();
    await other.request("terminal.command.run", { ...ref, command: "echo later" });
    await vi.waitFor(async () => expect((await other.request("terminal.command.state", ref)).pending).toHaveLength(2), { timeout: 10_000 });
    const prompt = "Explain this result";
    await client.request("session.send", { ...ref, input: [{ type: "text", text: prompt }], commandOutputIds: [chip.id] });
    await vi.waitFor(() => {
      const texts = harness === "claude" ? sdk.last().inputs.at(-1)?.message.content : rpc.calls("turn/start").at(-1)?.input;
      const sent = (texts as { text: string }[]).map(p => p.text).join("\n");
      expect(sent).toBe([prompt, "Terminal command: " + command, "Exit 7", row.output].join("\n"));
    });
    const { pending } = await other.request("terminal.command.state", ref);
    expect(pending).toMatchObject([{ command: "echo later" }]);
    await other.request("session.steer", { ...ref, input: [{ type: "text", text: "Use this too" }], commandOutputIds: [pending[0]!.id] });
    await vi.waitFor(() => {
      const parts = harness === "claude" ? sdk.last().inputs.at(-1)?.message.content : rpc.calls("turn/steer").at(-1)?.input;
      expect((parts as { text: string }[]).map(p => p.text).join("\n")).toBe("Use this too\n" + pending[0]!.text);
    });
    expect(await client.request("terminal.command.state", ref)).toEqual({ running: null, pending: [] });
    expect(rpc.calls("thread/shellCommand")).toEqual([]);
  });

  it("stops only the identified command and attaches its status and stderr once", async () => {
    const fake = new FakeHarness();
    const { connect } = await start([fake]);
    const client = await connect();
    const { id: sessionId } = await client.request("session.create", { harness: fake.id, draft: { mode: "ask" } });
    const ref = { sessionId }, command = "Start-Sleep 60";
    await client.request("terminal.command.run", { ...ref, command });
    const { running } = await client.request("terminal.command.state", ref);
    const send = (commandOutputIds?: string[]) => client.request("session.send", { ...ref, input: [{ type: "text", text: "Result?" }], commandOutputIds });
    await expect(send()).rejects.toThrow("stop it before sending");
    await client.request("terminal.command.stop", { ...ref, id: "stale" });
    expect((await client.request("terminal.command.state", ref)).running).toBe(running);
    await client.request("terminal.command.stop", { ...ref, id: running! });
    await vi.waitFor(async () => expect((await client.request("terminal.command.state", ref)).pending).toHaveLength(1), { timeout: 10_000 });
    await client.request("terminal.command.run", { ...ref, command: "[Console]::Error.WriteLine('details')" });
    await vi.waitFor(async () => expect((await client.request("terminal.command.state", ref)).pending).toHaveLength(2), { timeout: 10_000 });
    expect((await client.request("session.subscribe", ref)).view.items).toContainEqual(expect.objectContaining({ id: running, status: "interrupted", origin: "composer-shell" }));
    const { pending } = await client.request("terminal.command.state", ref);
    const commandOutputIds = pending.map(p => p.id);
    await expect(client.request("session.steer", { ...ref, input: [{ type: "text", text: "Try steer" }], commandOutputIds })).rejects.toThrow();
    expect((await client.request("terminal.command.state", ref)).pending).toEqual(pending);
    await send(commandOutputIds);
    await send();
    const sent = fake.sessions[0]!.sent;
    expect(sent[0]?.slice(1)).toEqual([
      { type: "text", text: "Terminal command: Start-Sleep 60\nStopped" },
      { type: "text", text: "Terminal command: [Console]::Error.WriteLine('details')\nExit 0\ndetails" },
    ]);
    expect(sent[1]).toEqual([{ type: "text", text: "Result?" }]);
  });

  it.runIf(process.platform === "win32")("passes a typographic apostrophe in the launcher path and its argument through PowerShell", async () => {
    const dir = mkdtempSync(join(tmpdir(), "O’Neil-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, "read argument.ps1");
    writeFileSync(file, "[Console]::Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($args[0])))");
    const argument = "O’Neil’s folder";
    const { stdout } = await promisify(execFile)("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
      "-Command", toPowerShell([file, argument])], { windowsHide: true, timeout: 30_000 });
    expect(Buffer.from(stdout, "base64").toString()).toBe(argument);
    // Windows PowerShell can take several seconds to start on a busy CI runner.
  }, 40_000);

  it("quotes arguments literally for PowerShell", () => {
    expect(toPowerShell(["C:/O’Neil/cli.exe", "‘one’‚two‛"])).toBe("& 'C:/O’’Neil/cli.exe' '‘‘one’’‚‚two‛‛'");
    expect(toPowerShell(["C:\\Program Files\\x.exe", "auth", "it's"])).toBe("& 'C:\\Program Files\\x.exe' 'auth' 'it''s'");
  });
});
