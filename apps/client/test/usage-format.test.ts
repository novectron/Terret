import { expect, it } from "vitest";
import { formatCost, usageAmountRows } from "../src/renderer/usage/UsageDetails.tsx";
import { recentDays, usageDateTime, usageDay } from "../src/renderer/usage/usage-date.ts";

it("formats local usage days and omits seconds from reading times", () => {
  const time = new Date(2026, 11, 2, 23, 58, 42);
  expect(usageDay("2026-12-02")).toBe(time.toLocaleDateString(undefined, { dateStyle: "medium" }));
  expect(usageDateTime.format(time)).toBe(time.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }));
});

it("shows the reported total in usage details", () => {
  const rows = usageAmountRows({ inputTokens: 73000, outputTokens: 3240, totalTokens: 76240 });
  expect(rows).toContainEqual({ key: "inputTokens", label: "Input", text: (73000).toLocaleString() });
  expect(rows).toContainEqual({ key: "totalTokens", label: "Total tokens", text: (76240).toLocaleString() });
});

it("lists recent local days across a month and year change", () => {
  expect(recentDays(3, new Date(2027, 0, 1, 23, 59))).toEqual(["2026-12-30", "2026-12-31", "2027-01-01"]);
});

it("shows cents for larger costs and every digit of a small one", () => {
  expect([18.4, 14, 1.23456, 0.00125].map(formatCost).map(text => text.replace(/[^\d]/g, ""))).toEqual(["1840", "1400", "123", "000125"]);
});
