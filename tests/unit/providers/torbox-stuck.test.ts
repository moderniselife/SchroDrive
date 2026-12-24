import { describe, expect, test } from "bun:test";
import { torboxStuck } from "../../../src/providers/torbox";

const now = Date.parse("2026-12-18T10:00:00Z");
const hoursAgo = (h: number) => new Date(now - h * 3_600_000).toISOString();

describe("torboxStuck", () => {
  test("off by default (0 hours): nothing counts as stuck", () => {
    expect(torboxStuck({ download_finished: false, seeds: 0, created_at: hoursAgo(500) }, 0, now)).toBe(false);
  });
  test("unfinished, no seeders, older than the limit: stuck", () => {
    for (const state of ["checking", "incomplete", "metaDL"]) {
      expect(torboxStuck({ download_state: state, download_finished: false, seeds: 0, created_at: hoursAgo(13) }, 12, now)).toBe(true);
    }
  });
  test("younger than the limit: still has time", () => {
    expect(torboxStuck({ download_finished: false, seeds: 0, created_at: hoursAgo(11) }, 12, now)).toBe(false);
  });
  test("has seeders: downloading, however slowly", () => {
    expect(torboxStuck({ download_finished: false, seeds: 3, created_at: hoursAgo(48) }, 12, now)).toBe(false);
  });
  test("finished: never stuck", () => {
    expect(torboxStuck({ download_finished: true, seeds: 0, created_at: hoursAgo(48) }, 12, now)).toBe(false);
  });
  test("one that never got a byte can have a shorter limit; one that did keeps the long one", () => {
    const item = (progress: number) => ({ download_finished: false, seeds: 0, progress, created_at: hoursAgo(2) });
    expect(torboxStuck(item(0), 12, now, 1)).toBe(true);
    expect(torboxStuck(item(0.4), 12, now, 1)).toBe(false);
    expect(torboxStuck(item(0), 12, now)).toBe(false);
    expect(torboxStuck(item(0), 0, now, 1)).toBe(true);
  });
  test("no added time: left alone", () => {
    expect(torboxStuck({ download_finished: false, seeds: 0 }, 12, now)).toBe(false);
  });
});
