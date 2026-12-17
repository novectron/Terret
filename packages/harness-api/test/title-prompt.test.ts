import { expect, it } from "vitest";
import { cleanTitle } from "../src/title-prompt.ts";

it.each([
  ['"Fix login bug."', "Fix login bug"],
  ["## **Fix login bug**\nMore text", "Fix login bug"],
  ["Use v1.2 of 'foo' now", "Use v1.2 of 'foo' now"],
  ['" . "', undefined],
  ["x".repeat(81), undefined],
  [null, undefined],
])("cleans the title %j", (text, title) => {
  expect(cleanTitle(text)).toBe(title);
});

it("cleans a title with a long run of spaces in linear time", () => {
  const started = performance.now();
  expect(cleanTitle("a" + "\t".repeat(200_000) + "b")).toBeUndefined();
  expect(performance.now() - started).toBeLessThan(1000);
});
