import { afterEach, expect, it, vi } from "vitest";
import { lookupRelease, type UpdateInstallation } from "@terret/harness-api";
import { ReleaseChecks } from "../src/release-checks.ts";

vi.mock("@terret/harness-api", async original => ({
  ...await original<typeof import("@terret/harness-api")>(), lookupRelease: vi.fn(),
}));
const lookup = vi.mocked(lookupRelease);
const probe: UpdateInstallation = { path: "C:/tools/tool.exe", version: "1.0.0", route: "npm",
  source: { kind: "npm", executable: "npm", package: "agent", tag: "stable" } };
afterEach(() => { vi.useRealTimers(); lookup.mockReset(); });

it("shares lookups, bypasses expired or refreshed answers and rechecks changed installations", async () => {
  vi.useFakeTimers();
  const cache = new ReleaseChecks();
  lookup.mockResolvedValue("1.2.0");
  await Promise.all([cache.lookup("fake", probe, false), cache.lookup("fake", probe, false)]);
  await cache.lookup("fake", probe, false);
  expect(lookup).toHaveBeenCalledTimes(1);
  await cache.lookup("fake", probe, true);
  await vi.advanceTimersByTimeAsync(3600001);
  await cache.lookup("fake", probe, false);
  await cache.lookup("fake", { ...probe, version: "1.1.0" }, false);
  await cache.lookup("fake", { ...probe, route: "self" }, false);
  expect(lookup).toHaveBeenCalledTimes(5);
  expect(await cache.lookup("fake", { ...probe, source: undefined }, false)).toEqual({ status: "unknown" });
  expect(lookup).toHaveBeenCalledTimes(5);
});

it("limits slow checks and never caches a failed answer", async () => {
  vi.useFakeTimers();
  const cache = new ReleaseChecks();
  lookup.mockResolvedValue("1.0.0").mockImplementationOnce(() => new Promise(() => {})).mockRejectedValueOnce(new Error("offline"));
  const pending = cache.lookup("fake", probe, false);
  await vi.advanceTimersByTimeAsync(20001);
  expect(await pending).toEqual({ status: "error" });
  expect(lookup.mock.calls[0]?.[1].aborted).toBe(true);
  expect(await cache.lookup("fake", probe, false)).toEqual({ status: "error" });
  expect(await cache.lookup("fake", probe, false)).toMatchObject({ status: "current" });
});
