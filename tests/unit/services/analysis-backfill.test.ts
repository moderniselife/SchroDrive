import { describe, expect, test } from "bun:test";
import { analysisPass, backfillEnabled, needsAnalysis, prioritise, type Candidate } from "../../../src/services/analysisBackfill";

const file = (duration?: number) => ({ Media: [{ ...(duration ? { duration } : {}), Part: [{ file: "/x.mkv" }] }] });

describe("needsAnalysis", () => {
  test("a file with no running time on any version needs analysing", () => {
    expect(needsAnalysis(file())).toBe(true);
  });
  test("one analysed version is enough", () => {
    expect(needsAnalysis({ Media: [{ Part: [{ file: "/a.mkv" }] }, { duration: 1000, Part: [{ file: "/b.mkv" }] }] })).toBe(false);
  });
  test("the agent's runtime on the item itself doesn't count: Plex hasn't read the file", () => {
    expect(needsAnalysis({ duration: 1320000, ...file() })).toBe(true);
  });
  test("items without a file are skipped", () => {
    expect(needsAnalysis({ Media: [] })).toBe(false);
    expect(needsAnalysis({})).toBe(false);
  });
});

describe("prioritise", () => {
  test("watched shows, then movies, then the rest; newest first within each", () => {
    const c = (key: string, tier: number, addedAt: number): Candidate => ({ key, title: key, tier, addedAt });
    const order = prioritise([c("other-old", 2, 1), c("movie", 1, 5), c("watched-old", 0, 1), c("other-new", 2, 9), c("watched-new", 0, 9)]).map((x) => x.key);
    expect(order).toEqual(["watched-new", "watched-old", "movie", "other-new", "other-old"]);
  });
});

describe("backfillEnabled", () => {
  test("on by default, off when asked", () => {
    expect(backfillEnabled(undefined)).toBe(true);
    expect(backfillEnabled("off")).toBe(false);
    expect(backfillEnabled("false")).toBe(false);
  });
});

describe("analysisPass", () => {
  const items: Candidate[] = [1, 2, 3].map((n) => ({ key: String(n), title: `t${n}`, tier: 1, addedAt: n }));
  const base = { sleep: async () => {}, save: () => {}, concurrency: 1, scanning: async () => false, mountsReady: async () => true };

  test("analyses each item, and remembers failures so they wait a day", async () => {
    const progress = { failedAt: {} as Record<string, number> };
    const n = await analysisPass({ ...base, progress, now: () => 1_000_000_000, candidates: async () => items, analyse: async (k) => k !== "2", streaming: async () => false });
    expect(n).toBe(2);
    expect(Object.keys(progress.failedAt)).toEqual(["2"]);
  });

  test("skips items that failed within the last day", async () => {
    const seen: string[] = [];
    const now = 1_000_000_000;
    await analysisPass({ ...base, progress: { failedAt: { "2": now - 60_000 } }, now: () => now, candidates: async () => items, analyse: async (k) => { seen.push(k); return true; }, streaming: async () => false });
    expect(seen).toEqual(["1", "3"]);
  });

  test("waits while someone is watching", async () => {
    let t = 1_000_000_000, watching = 2, waited = 0;
    await analysisPass({
      ...base,
      progress: { failedAt: {} },
      now: () => (t += 31_000),
      sleep: async () => { waited++; },
      candidates: async () => items.slice(0, 1),
      analyse: async () => true,
      streaming: async () => watching-- > 0,
    });
    expect(waited).toBe(2);
  });

  test("waits while a mount is down", async () => {
    let t = 1_000_000_000, down = 1, waited = 0;
    await analysisPass({
      ...base,
      progress: { failedAt: {} },
      now: () => (t += 31_000),
      sleep: async () => { waited++; },
      candidates: async () => items.slice(0, 1),
      analyse: async () => true,
      streaming: async () => false,
      mountsReady: async () => down-- <= 0,
    });
    expect(waited).toBe(1);
  });
});
