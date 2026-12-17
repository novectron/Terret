import { execFileSync, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join, relative } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { ComposerEditor } from "../src/composer-editor.ts";
import { probeEditors } from "../src/editors.ts";
import { accessRules, userSid } from "./acl.ts";

vi.mock("node:child_process", async importOriginal => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: vi.fn(), execFileSync: vi.fn(actual.execFileSync) };
});

async function setup() {
  const data = await mkdtemp(join(tmpdir(), "terret editor & draft-"));
  const spawnEditor = vi.mocked(spawn);
  const process = Object.assign(new EventEmitter(), { unref() {} });
  spawnEditor.mockReset().mockReturnValue(process as unknown as ReturnType<typeof spawn>);
  onTestFinished(() => rm(data, { recursive: true, force: true }));
  const exe = join(data, "Code.exe");
  const cli = join(data, "123abc", "resources", "app", "out", "cli.js");
  await mkdir(dirname(cli), { recursive: true });
  await mkdir(join(data, "bin"));
  await writeFile(join(data, "bin", "code.cmd"), '"%~dp0..\\Code.exe" "%~dp0..\\123abc\\resources\\app\\out\\cli.js" %*');
  for (const file of [exe, cli]) await writeFile(file, "");
  const launched = async () => {
    await vi.waitFor(() => expect(spawnEditor).toHaveBeenCalledOnce(), { timeout: 7500 });
    const [exe, args, options] = spawnEditor.mock.calls[0]!;
    return { exe, args: args as string[], options, path: (args as string[]).at(-1)! };
  };
  return { data, exe, cli, process, launched };
}

it("waits for the preferred editor CLI and imports the saved text before cleaning up", async () => {
  const { data, exe, cli, process, launched } = await setup();
  const service = new ComposerEditor(data);
  const edit = service.start("draft", "Original @path", undefined,
    { executable: exe, preferred: "", external: "preferred" }, [], { VISUAL: "ignored" });
  const completed = vi.fn();
  void edit.then(completed, completed);
  const launch = await launched();
  try {
    expect(launch.exe).toBe(exe);
    expect(launch.args).toEqual([cli, "--wait", launch.path]);
    expect(launch.options).toMatchObject({ env: { ELECTRON_RUN_AS_NODE: "1" } });
    expect(dirname(dirname(dirname(launch.path)))).toBe(await realpath(tmpdir()));
    expect(launch.path.startsWith(data)).toBe(false);
    expect(await readFile(launch.path, "utf8")).toBe("Original @path");
    await writeFile(launch.path, "\uFEFFEdited café\r\n\r\n");
    expect(completed).not.toHaveBeenCalled();
  } finally { process.emit("exit", 0, null); }
  const receipt = await edit;
  expect(receipt?.text).toBe("Edited café\n\n");
  expect(new ComposerEditor(data).status("draft")).toEqual(receipt);
  service.resolve("draft", receipt!.token);
  expect(await readdir(dirname(dirname(launch.path)))).toEqual([]);
});

it("prefers VISUAL, preserves quoted arguments and discards the file on editor failure", async () => {
  const { data, exe, cli, process, launched } = await setup();
  const edit = new ComposerEditor(data).start("draft", "Original", undefined, undefined, [],
    { VISUAL: '"' + exe + '" --wait --locale "en-US"', EDITOR: "ignored" });
  const failure = expect(edit).rejects.toThrow("exited unsuccessfully");
  const launch = await launched();
  try { expect(launch.args).toEqual([cli, "--wait", "--locale", "en-US", launch.path]); }
  finally { process.emit("exit", 1, null); }
  await failure;
  expect(await readdir(dirname(dirname(launch.path)))).toEqual([]);
});

it("rejects files that the editor saved in another encoding", async () => {
  const { data, exe, process, launched } = await setup();
  const edit = new ComposerEditor(data).start("draft", "Original", undefined, undefined, [], { EDITOR: exe });
  const failure = expect(edit).rejects.toThrow(/UTF-8/);
  const launch = await launched();
  try { await writeFile(launch.path, Buffer.from([0xff, 0xfe, 0x61, 0x00])); }
  finally { process.emit("exit", 0, null); }
  await failure;
  expect(await readdir(dirname(dirname(launch.path)))).toEqual([]);
});

it.each(["VISUAL", "EDITOR", "discovery"] as const)("skips unsafe PATH entries for %s", async choice => {
  const { data, exe, process: editor, launched } = await setup();
  const folders = ["session", "project", "worktrees"].map(name => join(data, name));
  const tools = folders.map(root => join(root, "tools", "bin"));
  for (const path of tools) {
    await mkdir(path, { recursive: true });
    await writeFile(join(path, "Code.exe"), "");
  }
  // Work beside the data folder so the entry stays relative when the checkout is on another drive.
  const cwd = process.cwd();
  process.chdir(dirname(data));
  onTestFinished(() => process.chdir(cwd));
  const relativeInstall = basename(data);
  const env = { PATH: [relativeInstall, ...tools, data].join(delimiter), ...(choice === "discovery" ? {} : { [choice]: "code" }) };
  expect(probeEditors({ PATH: [relativeInstall, ...tools].join(delimiter) }, folders).find(e => e.label === "VS Code")?.path).toBeNull();
  const result = new ComposerEditor(data).start("draft", "Draft", undefined, undefined, folders, env);
  const launch = await launched();
  try { expect(await realpath(launch.exe)).toBe(await realpath(exe)); }
  finally { editor.emit("exit", 0, null); }
  await expect(result).resolves.toBeNull();
});

it.skipIf(process.platform !== "win32")("puts an explicit user-only ACL on the edit folder and receipt despite a shared TEMP ACL", async () => {
  const { data, exe, process: editor, launched } = await setup();
  const icacls = join(process.env.SystemRoot!, "System32", "icacls.exe");
  const run = (file: string, args: string[]) => execFileSync(file, args, { encoding: "utf8", shell: false, windowsHide: true });
  const sid = userSid();
  const parent = join(data, "shared-temp");
  await mkdir(parent);
  run(icacls, [parent, "/grant:r", "*S-1-1-0:(OI)(CI)RX"]);
  vi.stubEnv("TEMP", parent);
  vi.stubEnv("TMP", parent);
  try {
    const service = new ComposerEditor(data);
    const edit = service.start("draft", "Original", undefined, undefined, [], { EDITOR: exe });
    const launch = await launched();
    try {
      expect(accessRules(dirname(launch.path))).toEqual([`protected ${sid} Allow FullControl ContainerInherit, ObjectInherit inherited=False`]);
      await writeFile(launch.path, "Edited");
    } finally { editor.emit("exit", 0, null); }
    await expect(edit).resolves.toMatchObject({ text: "Edited" });
    const root = dirname(dirname(launch.path));
    const [receipt] = await readdir(root);
    expect(accessRules(join(root, receipt!))).toEqual([`protected ${sid} Allow FullControl None inherited=False`]);
  } finally { vi.unstubAllEnvs(); }
});

it.skipIf(process.platform !== "win32").each(["edit folder", "receipt"])("refuses external editing if securing the %s fails", async target => {
  const { data, exe, process: editor, launched } = await setup();
  const run = vi.mocked(execFileSync);
  const execute = run.getMockImplementation()!;
  run.mockImplementation((file, args, options) => {
    const path = (options as { env?: NodeJS.ProcessEnv } | undefined)?.env?.TERRET_ACL_PATH;
    if (path && (target === "receipt" ? basename(path) === "returned.json" : /^edit-/.test(basename(path))))
      throw new Error("Access denied");
    return execute(file, args, options);
  });
  try {
    const service = new ComposerEditor(data);
    const edit = service.start("draft", "Original", undefined, undefined, [], { EDITOR: exe });
    const failure = expect(edit).rejects.toThrow("could not secure the temporary editor folder or receipt");
    if (target === "edit folder") {
      await failure;
      expect(spawn).not.toHaveBeenCalled();
    } else {
      const launch = await launched();
      try { await writeFile(launch.path, "Edited"); }
      finally { editor.emit("exit", 0, null); }
      await failure;
      expect(await readdir(dirname(dirname(launch.path)))).toEqual([]);
    }
    expect(service.status("draft")).toBeNull();
  } finally { run.mockImplementation(execute); }
});
