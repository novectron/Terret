import { afterEach, expect, it, vi } from "vitest";
import { readToolOutput } from "@terret/platform";
import { lookupRelease } from "../src/index.ts";

vi.mock("@terret/platform", () => ({ readToolOutput: vi.fn() }));
const output = vi.mocked(readToolOutput);
const signal = new AbortController().signal;
afterEach(() => { vi.unstubAllGlobals(); output.mockReset(); });

it("uses the requested npm package and tag without running an install", async () => {
  const source = { kind: "npm", executable: "C:/tools/npm.cmd", package: "@vendor/cli", tag: "stable" } as const;
  output.mockResolvedValueOnce('"2.1.345"\r\n');
  expect(await lookupRelease(source, signal)).toBe("2.1.345");
  expect(output).toHaveBeenCalledWith(source.executable,
    ["view", source.package, "dist-tags.stable", "--json", "--fetch-retries=0"], { signal, timeout: 18_000 });
  for (const value of ['"2.0.0-beta"', '["1.0.0"]', "null", "malformed"]) {
    output.mockResolvedValueOnce(value);
    expect(await lookupRelease(source, signal)).toBeUndefined();
  }
});

it("matches one full WinGet package ID independently of translated headings", async () => {
  const source = { kind: "winget", executable: "winget.exe", id: "Anthropic.ClaudeCode" } as const;
  const header = "Name        Id                   Version\r\n----------------------------------------\r\n";
  const row = "Claude Code Anthropic.ClaudeCode 2.1.351\r\n";
  output.mockResolvedValueOnce(header + row);
  expect(await lookupRelease(source, signal)).toBe("2.1.351");
  expect(output).toHaveBeenCalledWith(source.executable,
    ["search", "--id", source.id, "--exact", "--source", "winget", "--disable-interactivity"], { signal, timeout: 18_000 });
  for (const value of ["", row + row, "Claude Code Anthropic.Claude… 2.1.351", "Claude Code Anthropic.ClaudeCode 2.x",
    "Claude Code Anthropic.ClaudeCode.Other 2.1.351"]) {
    output.mockResolvedValueOnce(header + value);
    expect(await lookupRelease(source, signal)).toBeUndefined();
  }
});

it("accepts only a successful plain release number from a channel endpoint", async () => {
  const source = { kind: "text", url: "https://example.invalid/stable" } as const;
  const fetch = vi.fn().mockResolvedValueOnce(new Response("2.1.345\n"))
    .mockResolvedValueOnce(new Response("<html>1.0.0</html>"))
    .mockResolvedValueOnce(new Response("2.1.345" + " ".repeat(200)))
    .mockResolvedValueOnce(new Response("2.1.345", { status: 404 }));
  vi.stubGlobal("fetch", fetch);
  expect(await lookupRelease(source, signal)).toBe("2.1.345");
  expect(await lookupRelease(source, signal)).toBeUndefined();
  expect(await lookupRelease(source, signal)).toBeUndefined();
  await expect(lookupRelease(source, signal)).rejects.toThrow("Release lookup failed");
});
