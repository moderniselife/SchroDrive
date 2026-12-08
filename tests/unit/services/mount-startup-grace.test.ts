import { describe, expect, test } from "bun:test";
import { mountStillStarting } from "../../../src/services/mount";

describe("mount startup grace", () => {
  const now = 1_000_000_000;

  test("an alive rclone that hasn't mounted yet is still starting", () => {
    expect(mountStillStarting({ mounted: false, alive: true, startedAt: now - 6 * 60_000, now, graceMs: 30 * 60_000 })).toBe(true);
  });

  test("a mounted path is never 'starting' (an empty or hung mount is a real failure)", () => {
    expect(mountStillStarting({ mounted: true, alive: true, startedAt: now - 60_000, now, graceMs: 30 * 60_000 })).toBe(false);
  });

  test("a dead rclone is a failure", () => {
    expect(mountStillStarting({ mounted: false, alive: false, startedAt: now - 60_000, now, graceMs: 30 * 60_000 })).toBe(false);
  });

  test("past the grace period it counts as failed", () => {
    expect(mountStillStarting({ mounted: false, alive: true, startedAt: now - 31 * 60_000, now, graceMs: 30 * 60_000 })).toBe(false);
  });

  test("unknown start time falls back to the old behaviour", () => {
    expect(mountStillStarting({ mounted: false, alive: true, now })).toBe(false);
  });
});
