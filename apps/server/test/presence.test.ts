import type { RateLimitWindow, SessionStatus } from "@terret/protocol";
import { describe, expect, it } from "vitest";
import { derivePresence, isLimitFailure, rateLimitResetAt } from "../src/fabric/presence.ts";

const now = 1000;
const idle = { archived: false, harnessAvailable: true, status: "idle" as SessionStatus, pendingRequests: 0,
  held: false, compacting: false, rateLimitResetAt: 0 };
const window = (usedPercent: number, resetsAt: number | null): RateLimitWindow => ({ label: "Quota", usedPercent, resetsAt });

describe("member presence", () => {
  it.each([
    [{}, "idle"], [{ status: "closed" }, "idle"], [{ status: "starting" }, "idle"],
    [{ status: "working" }, "working"], [{ status: "error" }, "error"], [{ held: true }, "held"],
    [{ status: "working", held: true }, "held"], [{ status: "awaiting-input", held: true }, "blocked"],
    [{ status: "working", pendingRequests: 1 }, "blocked"], [{ status: "working", compacting: true }, "blocked"],
    [{ rateLimitResetAt: null }, "blocked"], [{ rateLimitResetAt: now + 1 }, "blocked"],
    [{ rateLimitResetAt: now }, "idle"], [{ rateLimitResetAt: now - 1, held: true }, "held"],
    [{ harnessAvailable: false, held: true }, "offline"], [{ archived: true, rateLimitResetAt: null }, "offline"],
  ] as const)("derives %j as %s", (state, expected) => {
    expect(derivePresence({ ...idle, ...state }, now)).toBe(expected);
  });

  it("waits for every full window, ignoring partial and expired windows", () => {
    const windows = [window(100, 2000), window(104, 3000), window(100, 950), window(99, 5000)];
    expect(rateLimitResetAt(windows, now)).toBe(3000);
    expect(rateLimitResetAt(windows, 3000)).toBe(0);
    expect(rateLimitResetAt([window(100, null), ...windows], now)).toBeNull();
  });

  it("uses the next reported reset for a limit failure, or waits for an update", () => {
    expect(rateLimitResetAt([window(80, 3000), window(97, 2000)], now, null)).toBe(2000);
    expect(rateLimitResetAt([window(100, 950)], now, null)).toBeNull();
    expect(rateLimitResetAt([], now, 2000)).toBe(2000);
    expect(rateLimitResetAt([window(100, 3000)], now, 2000)).toBe(3000);
    expect(rateLimitResetAt([], now)).toBe(0);
    const failed = { type: "turn.completed", outcome: "failed", turnId: "turn", durationMs: null, error: null } as const;
    for (const error of ["Rate limit reached", "usage_limit_exceeded", "Too many requests", "HTTP 429"]) {
      expect(isLimitFailure({ ...failed, error })).toBe(false);
    }
    expect(isLimitFailure({ ...failed, rateLimitResetAt: null })).toBe(true);
    expect(isLimitFailure({ ...failed, rateLimitResetAt: 2000 })).toBe(true);
    expect(isLimitFailure({ ...failed, error: "Context window exceeded" })).toBe(false);
    expect(isLimitFailure({ ...failed, outcome: "interrupted", error: "rate limited" })).toBe(false);
  });
});
