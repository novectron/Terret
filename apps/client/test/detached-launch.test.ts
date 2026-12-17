import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { forceExit, isAlive, launchDetached, processStart } from "../src/main/detached-launch.ts";

it.skipIf(process.platform !== "win32")("passes portable paths literally and terminates only the verified process instance", async () => {
  const folder = mkdtempSync(join(tmpdir(), "terret-detached-"));
  const script = join(folder, "portable\u2019s script.mjs"), output = join(folder, "user\u2019s data.json");
  try {
    writeFileSync(script, `import { writeFileSync } from "node:fs";
      writeFileSync(process.argv[2], JSON.stringify(process.argv.slice(3)));
      setTimeout(() => {}, 12_000);`);
    const args = ["D:\\Portable\u2018Folder\\", "a\u2019b"];
    const owner = await launchDetached(process.execPath, [script, output, ...args], process.env);
    try {
      await vi.waitFor(() => expect(JSON.parse(readFileSync(output, "utf8"))).toEqual(args));
      expect(owner.startedAt).toMatch(/^\d+$/);
      expect(await processStart(owner.pid)).toBe(owner.startedAt);
      expect(await forceExit({ pid: owner.pid, startedAt: "0" })).toBe(false);
      expect(isAlive(owner.pid)).toBe(true);
      expect(await forceExit(owner)).toBe(true);
      expect(isAlive(owner.pid)).toBe(false);
    } finally {
      if (owner.startedAt && isAlive(owner.pid)) await forceExit(owner);
    }
  } finally { rmSync(folder, { recursive: true, force: true }); }
});
