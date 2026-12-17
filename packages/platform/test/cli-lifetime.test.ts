import { spawn } from "node:child_process";
import { once } from "node:events";
import { expect, it, vi } from "vitest";
import { killProcessTree } from "../src/executables.ts";

it.runIf(process.platform === "win32")("stops harness trees after a hard server kill and leaves other workers running", async () => {
  const cli = `
    const tool = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"],
      { stdio: "ignore", windowsHide: true });
    process.send(tool.pid);
  `;
  const server = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", `
    import { spawn } from "node:child_process";
    import { trackCli } from "${new URL("../src/cli-lifetime.ts", import.meta.url)}";
    const options = { stdio: ["ignore", "ignore", "ignore", "ipc"], detached: true, windowsHide: true };
    const harness = spawn(process.execPath, ["-e", ${JSON.stringify(cli)}], options);
    trackCli(harness);
    const other = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], options);
    harness.on("message", tool => process.send([harness.pid, tool, other.pid]));
  `], { stdio: ["ignore", "ignore", "inherit", "ipc"], windowsHide: true });
  const cleanup = new Set<number>();
  try {
    const [[harness, tool, other]] = await once(server, "message", { signal: AbortSignal.timeout(5000) });
    for (const pid of [harness, tool, other]) {
      cleanup.add(pid);
      process.kill(pid, 0);
    }
    server.kill("SIGKILL");
    await vi.waitFor(() => {
      for (const pid of [harness, tool]) {
        expect(() => process.kill(pid, 0)).toThrow();
        cleanup.delete(pid);
      }
    }, { timeout: 10000 });
    expect(() => process.kill(other, 0)).not.toThrow();
  } finally {
    if (!server.killed) killProcessTree(server.pid);
    for (const pid of cleanup) {
      try { process.kill(pid); } catch { /* already gone */ }
    }
  }
});
