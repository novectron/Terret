import { expect, it } from "vitest";
import { shortAge } from "../src/renderer/ui/Age.tsx";

it.each([[0, "now"], [59, "now"], [60, "1m"], [3599, "59m"], [3600, "1h"], [86_399, "23h"], [86_400, "1d"],
  [6 * 86_400, "6d"], [7 * 86_400, "1w"], [364 * 86_400, "52w"], [365 * 86_400, "1y"], [-5, "now"]])("shows %i seconds as %s", (seconds, text) => {
  expect(shortAge(1e12, 1e12 + seconds * 1000)).toBe(text);
});
