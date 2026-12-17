import { expect, it } from "vitest";
import { scheduleDateInput, scheduleInstant, scheduleInterval } from "../src/renderer/shell/schedule-time.ts";

it("round-trips a time in the selected zone and handles daylight-saving transitions", () => {
  const zone = "America/New_York";
  expect(scheduleDateInput(scheduleInstant("2026-12-06T09:00", zone), zone)).toBe("2026-12-06T09:00");
  expect(scheduleInstant("2026-11-01T01:30", zone)).toBe(Date.parse("2026-11-01T05:30:00Z"));
  expect(() => scheduleInstant("2026-03-08T02:30", zone)).toThrow("does not exist");
});

it.each([[null, "One time"], [1, "Every minute"], [30, "Every 30 minutes"], [60, "Every hour"], [90, "Every 90 minutes"], [1440, "Every day"], [10080, "Every 7 days"]])(
  "describes an interval of %s minutes", (minutes, text) => { expect(scheduleInterval(minutes)).toBe(text); });
