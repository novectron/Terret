import { afterEach, expect, it, vi } from "vitest";
import { HarnessProbe } from "@terret/protocol";
import { ReleaseChecks } from "../src/release-checks.ts";

const probe = HarnessProbe.parse({ installed: true, path: "C:/tools/tool.exe", version: "1.0.0", team: { capable: false },
  setup: { updateChannel: "stable" }, auth: { state: "unknown" } });
afterEach(() => { vi.useRealTimers(); });

it("shares lookups, bypasses expired or refreshed answers and rechecks changed installations", async () => {
  vi.useFakeTimers();
  const cache = new ReleaseChecks();
  const adapter = { id: "fake", checkForUpdates: vi.fn(async () => ({ status: "available" as const, version: "1.2.0" })) };
  await Promise.all([cache.check(adapter, probe), cache.check(adapter, probe)]);
  await cache.check(adapter, probe);
  expect(adapter.checkForUpdates).toHaveBeenCalledTimes(1);
  await cache.check(adapter, probe, true);
  await vi.advanceTimersByTimeAsync(3600001);
  await cache.check(adapter, probe);
  await cache.check(adapter, { ...probe, version: "1.1.0" });
  await cache.check(adapter, { ...probe, setup: { updateChannel: "preview" } });
  expect(adapter.checkForUpdates).toHaveBeenCalledTimes(5);
  expect(await cache.check(adapter, { ...probe, setup: {} })).toEqual({ status: "unknown" });
  expect(adapter.checkForUpdates).toHaveBeenCalledTimes(5);
});

it("limits slow checks and never caches a failed answer", async () => {
  vi.useFakeTimers();
  const cache = new ReleaseChecks();
  const checkForUpdates = vi.fn(async (_: HarnessProbe, _signal: AbortSignal) => ({ status: "current" as const }))
    .mockImplementationOnce(() => new Promise(() => {})).mockRejectedValueOnce(new Error("offline"));
  const adapter = { id: "fake", checkForUpdates };
  const pending = cache.check(adapter, probe);
  await vi.advanceTimersByTimeAsync(20001);
  expect(await pending).toEqual({ status: "unknown" });
  expect(checkForUpdates.mock.calls[0]?.[1].aborted).toBe(true);
  expect(await cache.check(adapter, probe)).toEqual({ status: "unknown" });
  expect(await cache.check(adapter, probe)).toEqual({ status: "current" });
});
