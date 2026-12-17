import { expect, it, onTestFinished, vi } from "vitest";
import { EffortProbes } from "../src/effort.ts";
import { fakeQueryFactory } from "./fake-query.ts";

vi.mock("node:fs/promises", { spy: true });

it("accepts a valid in-flight effort read after its cache entry expires", async () => {
  const { readFile } = await import("node:fs/promises");
  vi.mocked(readFile).mockResolvedValue(Buffer.from("{}"));
  const now = vi.spyOn(Date, "now").mockReturnValue(0);
  const fake = fakeQueryFactory();
  let reportSettings!: (settings: unknown) => void;
  const settings = new Promise<unknown>(resolve => { reportSettings = resolve; });
  const report = { applied: { model: "first", effort: "low" } };
  const getSettings = vi.fn(async () => report as unknown).mockReturnValueOnce(settings);
  const probes = new EffortProbes(params => Object.assign(fake.factory(params), { getSettings }));
  onTestFinished(() => { probes.invalidate(); vi.restoreAllMocks(); });
  const first = probes.read(".", "first", {});
  await vi.waitFor(() => expect(getSettings).toHaveBeenCalledOnce());
  now.mockReturnValue(61_000);
  const newer = probes.read(".", "first", {});
  await new Promise(resolve => setImmediate(resolve));
  reportSettings(report);
  await expect(first).resolves.toMatchObject({ report });
  await expect(newer).resolves.toMatchObject({ report });
  expect(getSettings).toHaveBeenCalledTimes(2);
});
