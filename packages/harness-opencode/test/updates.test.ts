import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { lookupRelease } from "@terret/harness-api";
import { openCodeUpdate } from "../src/updates.ts";

const npm = "C:/prefix/node_modules/@opencode/cli/bin/opencode.exe";
const tool = async (name: string) => name;
const signal = new AbortController().signal;
const release = { name: "cli", channel: "latest", distribution: "npm", version: "2.6.1", active: true,
  metadata: { package: "@opencode/cli" } };
afterEach(() => { vi.unstubAllGlobals(); });

it.each([npm, join(homedir(), ".opencode", "bin", "opencode.exe")])("checks the v2 CLI feed for %s", async path => {
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({ ...release, command: "untrusted" }));
  vi.stubGlobal("fetch", fetch);
  const { source, action } = await openCodeUpdate(path, "2.4.3", tool);
  expect(fetch).not.toHaveBeenCalled();
  expect(await lookupRelease(source!, signal)).toBe("2.6.1");
  expect(fetch).toHaveBeenCalledWith("https://opencode.ai/update/api/latest/cli/npm",
    { signal: expect.any(AbortSignal), redirect: "error" });
  expect(action).toMatchObject({ command: ["opencode", "upgrade"], executablePolicy: "configured-cli",
    restartNote: expect.stringContaining("Restart") });
});

it("rejects inactive or mismatched releases and keeps the local command on lookup failure", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const { source, action } = await openCodeUpdate(npm, "2.4.3", tool);
  for (const patch of [{ active: false }, { active: "true" }, { channel: "preview" }, { distribution: "desktop" },
    { name: "server" }, { metadata: null }, { metadata: { package: "opencode-ai" } },
    { version: "1.2.3" }, { version: "2.6.1-beta" }, { version: "v2.6.1" }]) {
    fetch.mockResolvedValueOnce(Response.json({ ...release, ...patch }));
    expect(await lookupRelease(source!, signal)).toBeUndefined();
  }
  fetch.mockRejectedValueOnce(new Error("offline"));
  await expect(lookupRelease(source!, signal)).rejects.toThrow("offline");
  expect(action?.command).toEqual(["opencode", "upgrade"]);
});

it("uses only the WinGet CLI manifest for a WinGet installation", async () => {
  const path = "C:/WinGet/Packages/Anomaly.OpenCode_Microsoft.Winget.Source_8wekyb3d8bbwe/opencode.exe";
  expect(await openCodeUpdate(path, "2.2.7", tool)).toMatchObject({
    route: "winget", source: { kind: "winget", executable: "winget", id: "Anomaly.OpenCode" },
    action: { command: ["opencode", "upgrade"] },
  });
  const missing = await openCodeUpdate(path, "2.2.7", async () => undefined);
  expect(missing.source).toBeUndefined();
  expect(missing.action?.command).toEqual(["opencode", "upgrade"]);
});

it("never guesses a feed for another binary or an unverified release channel", async () => {
  for (const path of ["C:/tools/opencode.exe", "C:/prefix/node_modules/opencode-ai/bin/opencode.exe",
    "C:/WinGet/Packages/Anomaly.OpenCode.Desktop_Microsoft.Winget.Source_8wekyb3d8bbwe/opencode.exe"]) {
    expect((await openCodeUpdate(path, "2.6.1", tool)).source).toBeUndefined();
  }
  for (const version of [null, "1.2.3", "2.6.1-preview"]) {
    const row = await openCodeUpdate(npm, version, tool);
    expect(row.source).toBeUndefined();
    expect(row.action?.command).toEqual(["opencode", "upgrade"]);
  }
});
