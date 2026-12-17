import { describe, expect, it } from "vitest";
import { compareRelease, teamCapability } from "../src/index.ts";

it("skips comparisons with an unknown tested release", () => {
  expect(compareRelease("1.0.0", "unknown")).toBeUndefined();
});

describe("team minimum versions", () => {
  it.each([
    { name: "Claude Code", minimum: "2.1.332", older: "2.1.99", newer: "2.2.0" },
    { name: "Codex", minimum: "0.172.0", older: "0.171.999", newer: "1.0.0" },
  ])("checks the detected $name version numerically", ({ name, minimum, older, newer }) => {
    for (const version of [null, "unknown", older, `${minimum}-rc.1`]) {
      expect(teamCapability(name, version, minimum)).toEqual({ capable: false, reason: `Update ${name} to ${minimum} or later for team instructions and delivery receipts.` });
    }
    for (const version of [minimum, newer, `v${minimum}+local`]) {
      expect(teamCapability(name, version, minimum)).toEqual({ capable: true });
    }
  });
});
