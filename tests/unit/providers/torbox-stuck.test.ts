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
  test("no added time: left alone", () => {
    expect(torboxStuck({ download_finished: false, seeds: 0 }, 12, now)).toBe(false);
  });
});
