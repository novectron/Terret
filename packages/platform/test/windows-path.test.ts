import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, relative } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { executableCandidates, findOnPath, nativeExecutable, setupTool } from "../src/executables.ts";
import { refreshedPath, refreshServerPath, terminalEnvironment, windowsSearchPath } from "../src/windows-path.ts";

const { readAsync } = vi.hoisted(() => ({ readAsync: vi.fn() }));
vi.mock("node:child_process", async original => ({ ...await original<typeof import("node:child_process")>(),
  execFile: Object.assign(vi.fn(), { [Symbol.for("nodejs.util.promisify.custom")]: readAsync }) }));

it.runIf(process.platform === "win32")("shares an in-flight registry read and re-reads the server PATH on the next check", async () => {
  const oldRegistry = process.cwd(), portable = tmpdir();
  vi.stubEnv("PATH", [oldRegistry, portable, "stale"].join(";"));
  onTestFinished(() => { vi.unstubAllEnvs(); });
  readAsync.mockResolvedValueOnce({ stdout: `Machine\nOld;${oldRegistry}` }).mockResolvedValueOnce({ stdout: "Machine\nInstalled" });
  const [, terminalPath] = await Promise.all([refreshServerPath(), refreshedPath()]);
  expect(terminalPath).toBe(process.env.PATH);
  expect(process.env.PATH).toContain("Machine;Old");
  await refreshServerPath();
  expect(readAsync).toHaveBeenCalledTimes(2);
  expect(process.env.PATH).toContain("Machine;Installed");
  expect(process.env.PATH).not.toContain("Machine;Old");
  expect(process.env.PATH?.split(";")).not.toContain(oldRegistry);
  expect(process.env.PATH?.split(";")).toContain(portable);
});

it("prefers current machine and user paths and keeps a single copy of quoted entries", async () => {
  const portable = process.cwd();
  const env = { Path: `missing;"${portable}";${portable}`, ProgramFiles: "programs" };
  expect((await windowsSearchPath('C:\\Machine;"C:\\Tools Here"\r\nc:\\machine\\;C:\\Çağrı', env)).split(";"))
    .toEqual(["C:\\Machine", "C:\\Tools Here", "C:\\Çağrı", portable, join("programs", "nodejs"), join("programs", "Git", "cmd")]);
  expect((await windowsSearchPath("", env)).split(";")[0]).toBe(portable);
});

it.runIf(process.platform === "win32")("reads both PATH scopes anew for each terminal without duplicate environment keys", async () => {
  readAsync.mockResolvedValueOnce({ stdout: "Machine\r\nFirst User Path" }).mockResolvedValueOnce({ stdout: "Machine\r\nNew User Path" });
  const first = terminalEnvironment(await refreshedPath()), second = terminalEnvironment(await refreshedPath());
  expect(first.PATH).toContain("Machine;First User Path");
  expect(second.PATH).toContain("Machine;New User Path");
  expect(second.PATH).not.toContain("First User Path");
  expect(Object.keys(second).filter(key => key.toLowerCase() === "path")).toEqual(["PATH"]);
  expect(readAsync.mock.calls[0]?.[1].at(-1)).toMatch(/'Machine'.*'User'/);
});

it("bounds the read-only Git check and falls back on timeout", async () => {
  const file = nativeExecutable("git");
  expect(file).toBeTruthy();
  readAsync.mockRejectedValueOnce(new Error("Timed out"));
  expect(await setupTool("git")).toBeUndefined();
  expect(readAsync).toHaveBeenLastCalledWith(file, ["--version"], expect.objectContaining({ timeout: 4000, maxBuffer: 16384 }));
});

it("ignores relative PATH entries, the checkout, and relative CLI overrides", () => {
  const root = mkdtempSync(join(tmpdir(), "trusted-path-"));
  // Work from the temp folder so the entries stay relative when the checkout is on another drive.
  const cwd = process.cwd();
  process.chdir(root);
  onTestFinished(() => { process.chdir(cwd); rmSync(root, { recursive: true, force: true }); });
  const checkout = join(root, "checkout"), tools = join(root, "tools"), relativeTools = join(root, "relative");
  mkdirSync(join(checkout, ".git"), { recursive: true });
  mkdirSync(tools);
  mkdirSync(relativeTools);
  const ext = process.platform === "win32" ? ".exe" : "";
  for (const name of ["claude", "codex", "git", "gh"]) {
    for (const dir of [checkout, tools, relativeTools]) writeFileSync(join(dir, name + ext), "");
    const rel = relative(root, relativeTools);
    const env = { PATH: [".", rel, checkout, tools].join(delimiter) };
    expect(findOnPath(name, env)).toEqual([join(tools, name + ext)]);
    expect(executableCandidates(name, join(rel, name + ext), env)).toEqual([]);
  }
});

it("finds a native CLI in WinGet Links and npm.cmd in Program Files when PATH lacks both", () => {
  const root = mkdtempSync(join(tmpdir(), "setup-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const env = { PATH: "", LOCALAPPDATA: root, ProgramFiles: join(root, "Program Files") };
  const links = join(root, "Microsoft", "WinGet", "Links"), node = join(env.ProgramFiles, "nodejs");
  for (const dir of [links, node]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(links, "claude.exe"), "");
  writeFileSync(join(node, "npm.cmd"), "");
  expect(executableCandidates("claude", null, env)).toEqual([join(links, "claude.exe")]);
  expect(executableCandidates("npm", null, env)).toEqual([join(node, "npm.cmd")]);
});
