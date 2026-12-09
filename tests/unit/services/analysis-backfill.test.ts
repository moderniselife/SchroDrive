import { describe, expect, test } from "bun:test";
import { analysisPass, analysisRanges, backfillEnabled, needsAnalysis, prioritise, type Candidate } from "../../../src/services/analysisBackfill";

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

describe("analysisPass reads ahead of Plex", () => {
  const base = { sleep: async () => {}, save: () => {}, scanning: async () => false, mountsReady: async () => true, streaming: async () => false, now: () => 1_000_000_000 };
  const withFiles: Candidate[] = [1, 2, 3, 4, 5, 6].map((n) => ({ key: String(n), title: `t${n}`, tier: 1, addedAt: n, file: `/f${n}.mkv` }));

  test("each file is in the cache before Plex analyses it", async () => {
    const events: string[] = [];
    await analysisPass({
      ...base,
      progress: { failedAt: {} },
      candidates: async () => withFiles,
      warm: async (f) => { events.push(`read ${f}`); },
      analyse: async (k) => { events.push(`analyse /f${k}.mkv`); return true; },
      concurrency: 1,
      warmConcurrency: 2,
    });
    for (const c of withFiles) expect(events.indexOf(`read ${c.file}`)).toBeLessThan(events.indexOf(`analyse ${c.file}`));
  });

  test("reads stay at most `lead` items ahead of the analysis", async () => {
    let reads = 0, analysed = 0, maxAhead = 0;
    await analysisPass({
      ...base,
      progress: { failedAt: {} },
      candidates: async () => withFiles,
      warm: async () => { reads++; maxAhead = Math.max(maxAhead, reads - analysed); await Promise.resolve(); },
      analyse: async () => { await new Promise((r) => setTimeout(r, 2)); analysed++; return true; },
      concurrency: 1,
      warmConcurrency: 4,
      lead: 2,
    });
    expect(reads).toBe(6);
    expect(maxAhead).toBeLessThanOrEqual(3);
  });

  test("a file that can't be read goes to Plex to rescan, and isn't analysed", async () => {
    const analysed: string[] = [], repaired: string[] = [];
    const progress = { failedAt: {} as Record<string, number> };
    await analysisPass({
      ...base,
      progress,
      candidates: async () => withFiles.slice(0, 2),
      warm: async (f) => { if (f === "/f1.mkv") throw Object.assign(new Error("gone"), { code: "ENOENT" }); },
      repair: async (f) => { repaired.push(f); return true; },
      analyse: async (k) => { analysed.push(k); return true; },
      concurrency: 1,
    });
    expect(repaired).toEqual(["/f1.mkv"]);
    expect(analysed).toEqual(["2"]);
    expect(Object.keys(progress.failedAt)).toEqual(["1"]);
  });

  test("a slow read (timeout) still lets Plex try", async () => {
    const analysed: string[] = [];
    await analysisPass({
      ...base,
      progress: { failedAt: {} },
      candidates: async () => withFiles.slice(0, 1),
      warm: async () => { throw Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }); },
      repair: async () => true,
      analyse: async (k) => { analysed.push(k); return true; },
    });
    expect(analysed).toEqual(["1"]);
  });
});

describe("analysisRanges", () => {
  const MB = 1024 * 1024;
  test("start, middle and end of a large file, like Plex's analysis reads", () => {
    const size = 2251 * MB;
    const r = analysisRanges(size);
    expect(r[0]).toEqual([0, 32 * MB]);
    const mid = Math.floor(size / 2);
    expect(r[1][0]).toBeLessThan(mid);
    expect(r[1][1]).toBeGreaterThan(mid + 8 * MB);
    expect(r[2]).toEqual([size - 2 * MB, size]);
  });
  test("a small file is read whole", () => {
    expect(analysisRanges(50 * MB)).toEqual([[0, 50 * MB]]);
  });
});

describe("analysisPass pauses for space", () => {
  test("waits while the cache disk is nearly full", async () => {
    let t = 1_000_000_000, full = 1, waited = 0;
    await analysisPass({
      sleep: async () => { waited++; }, save: () => {}, scanning: async () => false, mountsReady: async () => true, streaming: async () => false,
      hasRoom: () => full-- <= 0,
      progress: { failedAt: {} },
      now: () => (t += 31_000),
      candidates: async () => [{ key: "1", title: "t", tier: 1, addedAt: 1 }],
      analyse: async () => true,
    });
    expect(waited).toBe(1);
  });
});

describe("analysisPass when Plex is busy", () => {
  test("a timeout counts as queued, not failed, and never pauses the pass", async () => {
    let paused = 0;
    const many: Candidate[] = Array.from({ length: 15 }, (_, n) => ({ key: String(n), title: `t${n}`, tier: 1, addedAt: n }));
    const progress = { failedAt: {} as Record<string, number> };
    await analysisPass({
      sleep: async (ms) => { if (ms >= 60_000) paused++; }, save: () => {}, scanning: async () => false, mountsReady: async () => true, streaming: async () => false,
      progress, now: () => 1_000_000_000, candidates: async () => many, analyse: async () => "timeout", concurrency: 1,
    });
    expect(paused).toBe(0);
    expect(Object.keys(progress.failedAt).length).toBe(15); // asked again tomorrow
  });

  test("failures with every mount working pause briefly, not for 15 minutes", async () => {
    const pauses: number[] = [];
    const many: Candidate[] = Array.from({ length: 10 }, (_, n) => ({ key: String(n), title: `t${n}`, tier: 1, addedAt: n }));
    await analysisPass({
      sleep: async (ms) => { pauses.push(ms); }, save: () => {}, scanning: async () => false, mountsReady: async () => true, streaming: async () => false,
      progress: { failedAt: {} }, now: () => 1_000_000_000, candidates: async () => many, analyse: async () => false, concurrency: 1,
    });
    expect(pauses).toContain(60_000);
    expect(pauses).not.toContain(15 * 60_000);
  });
});

describe("analysisPass when Plex isn't there", () => {
  const items: Candidate[] = [1, 2, 3].map((n) => ({ key: String(n), title: `t${n}`, tier: 1, addedAt: n, file: `/f${n}.mkv` }));
  const base = { save: () => {}, scanning: async () => false, mountsReady: async () => true, streaming: async () => false };

  test("waits while Plex is down, reading nothing", async () => {
    let t = 1_000_000_000, down = 2, waited = 0, reads = 0;
    await analysisPass({
      ...base,
      progress: { failedAt: {} },
      now: () => (t += 31_000),
      sleep: async () => { waited++; },
      candidates: async () => items.slice(0, 1),
      warm: async () => { reads++; },
      analyse: async () => true,
      plexUp: async () => down-- <= 0,
    });
    expect(waited).toBe(2);
    expect(reads).toBe(1);
  });

  test("Plex refusing connections isn't held against the files", async () => {
    const progress = { failedAt: {} as Record<string, number> };
    await analysisPass({
      ...base,
      progress,
      now: () => 1_000_000_000,
      sleep: async () => {},
      candidates: async () => items,
      warm: async () => {},
      analyse: async () => { throw Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:32400"), { code: "ECONNREFUSED" }); },
      plexUp: async () => true,
    });
    expect(Object.keys(progress.failedAt)).toEqual([]);
  });
});
