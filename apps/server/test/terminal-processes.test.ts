import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { TerminalHost } from "../src/terminal-host.ts";
import { silentLogger } from "../src/log.ts";
import type { ShellTerminal } from "../src/terminal-processes.ts";
import { LocalTerminalProcesses, windowsArgument } from "../src/terminal-processes.ts";

const { spawn, ptySpawn, execFile, refreshedPath, terminalEnvironment } = vi.hoisted(() => ({
  spawn: vi.fn(), ptySpawn: vi.fn(), execFile: vi.fn(), refreshedPath: vi.fn(async () => "new Git"), terminalEnvironment: vi.fn((path: string) => ({ PATH: path })),
}));
vi.mock("node-pty", () => ({ spawn: ptySpawn }));
vi.mock("node:child_process", async original => ({ ...await original<typeof import("node:child_process")>(), spawn, execFile }));
vi.mock("@terret/platform", async original => ({ ...await original<typeof import("@terret/platform")>(), refreshedPath, terminalEnvironment }));

async function run() {
  const child = Object.assign(new EventEmitter(), {
    pid: 123, kill: vi.fn(), exitCode: null as number | null, signalCode: null, stdout: new PassThrough(), stderr: new PassThrough(),
  });
  spawn.mockReturnValueOnce(child);
  const command = new LocalTerminalProcesses().run(process.cwd(), "background child");
  await Promise.resolve();
  return { child, command };
}
afterEach(() => { vi.useRealTimers(); vi.clearAllMocks(); });

it("launches each interactive, sign-in and composer shell with its newly read environment", async () => {
  const host = new LocalTerminalProcesses();
  ptySpawn.mockReturnValue({ pid: 123 });
  host.open(".", 80, 24, "old");
  host.open(".", 80, 24, "just installed", ["cli", "login"]);
  const { child, command } = await run();
  child.emit("close", 0);
  await command.done;
  expect(ptySpawn.mock.calls.map(call => call[2].env.PATH)).toEqual(["old", "just installed"]);
  expect(spawn.mock.calls[0]?.[2].env.PATH).toBe("new Git");
});

it.skipIf(process.platform !== "win32")("passes quoted policy values and empty tool lists directly to the native CLI", () => {
  ptySpawn.mockReturnValue({ pid: 123 });
  const cli = "C:/CLI with spaces/claude.exe";
  new LocalTerminalProcesses().open(".", 80, 24, "path", [cli, "--tools", "", "--settings",
    '{"deniedMcpServers":[{"serverName":"local docs"}]}'], true);
  expect(ptySpawn.mock.calls[0]?.slice(0, 2)).toEqual([cli,
    '"--tools" "" "--settings" "{\\"deniedMcpServers\\":[{\\"serverName\\":\\"local docs\\"}]}"']);
});

it("keeps a timed-out CLI close until exit and catch-up are acknowledged", async () => {
  vi.useFakeTimers();
  let exit!: Parameters<ShellTerminal["onExit"]>[0];
  const proc: ShellTerminal = {
    pid: 123, onData: vi.fn(), onExit: fn => { exit = fn; return { dispose() {} }; },
    resize: vi.fn(), write: vi.fn(), stop: vi.fn(),
  };
  const emit = vi.fn();
  const host = new TerminalHost(emit, silentLogger, { open: () => ({ proc, title: "CLI" }), run: vi.fn() });
  const launch = { purpose: "conversation" as const, owner: { sessionId: "s" }, nativeId: "native", policyVersion: "v" };
  const terminalId = (await host.execute({ op: "open", path: "", params: { key: "cli", cwd: ".", cols: 80, rows: 24, launch } }))!;
  const close = host.execute({ op: "close", params: { terminalId } });
  await vi.advanceTimersByTimeAsync(5000);
  expect(await close).toBe("pending");
  expect(host.tabs()).toMatchObject([{ terminalId, exitCode: null, launch }]);
  exit({ exitCode: 7 });
  expect(emit).toHaveBeenLastCalledWith({ type: "exit", terminalId, exitCode: 7 });
  expect(host.tabs()).toMatchObject([{ terminalId, exitCode: 7, launch }]);
  await host.execute({ op: "caughtUp", params: { terminalId } });
  expect(emit).toHaveBeenLastCalledWith({ type: "closed", terminalId });
  expect(host.tabs()).toEqual([]);
});

it("can stop a composer command while the registry read is pending", async () => {
  let finish!: (path: string) => void;
  refreshedPath.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const command = new LocalTerminalProcesses().run(".", "echo test");
  command.stop();
  finish("new Git");
  expect(await command.done).toEqual({ output: "", exitCode: null, stopped: true });
  expect(spawn).not.toHaveBeenCalled();
});

it("drains final output after shell exit and finishes even when a descendant holds both pipes open", async () => {
  vi.useFakeTimers();
  const { child, command } = await run();
  child.stdout.write("before exit\n");
  child.exitCode = 7;
  child.emit("exit", 7);
  child.stderr.write("last bytes\n");
  await vi.advanceTimersByTimeAsync(500);
  expect(child.stdout.destroyed && child.stderr.destroyed).toBe(true);
  expect(await command.done).toEqual({ output: "before exit\nlast bytes", exitCode: 7, stopped: false });
  command.stop();
  expect(execFile).not.toHaveBeenCalled();
});

it.each([false, true])("Stop releases the pipes and settles without a close event (shell exited %s)", async exited => {
  vi.useFakeTimers();
  const { child, command } = await run();
  child.stdout.write("captured");
  if (exited) { child.exitCode = 0; child.emit("exit", 0); }
  command.stop();
  if (!exited) {
    execFile.mock.calls[0]![3](new Error("taskkill was unavailable"));
    expect(child.kill).toHaveBeenCalledOnce();
    child.emit("exit", null);
  }
  await vi.advanceTimersByTimeAsync(250);
  expect(await command.done).toEqual({ output: "captured", exitCode: child.exitCode, stopped: true });
  expect(child.stdout.destroyed && child.stderr.destroyed).toBe(true);
  command.stop();
  expect(execFile).toHaveBeenCalledTimes(exited ? 0 : 1);
});

it.each([
  ["a b", '"a b"'],
  ['say "hi"', '"say \\"hi\\""'],
  ["C:\\dir\\", '"C:\\dir\\\\"'],
  ['a\\"b', '"a\\\\\\"b"'],
  ['\\\\"', '"\\\\\\\\\\""'],
])("quotes the Windows argument %j", (arg, quoted) => {
  expect(windowsArgument(arg)).toBe(quoted);
});

it("quotes a long backslash run in linear time", () => {
  const started = performance.now();
  expect(windowsArgument("\\".repeat(200_000) + "x")).toHaveLength(200_003);
  // Matching from each backslash of the run took about 14 seconds here.
  expect(performance.now() - started).toBeLessThan(1000);
});
