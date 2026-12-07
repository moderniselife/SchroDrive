import { describe, expect, test } from 'bun:test';
import { sweepOnce } from '../../../src/services/webdavRefresher';

const tree: Record<string, string[]> = {
  '/m': ['movies', 'tvs', 'readme.txt'],
  '/m/movies': ['Up (2009)'],
  '/m/movies/Up (2009)': [],
  '/m/tvs': ['Bluey'],
  '/m/tvs/Bluey': ['Season 1'],
  '/m/tvs/Bluey/Season 1': [],
};
const readdir = async (p: string) => (tree[p] || []).map((name) => ({ name, isDirectory: () => !name.includes('.txt') })) as any;

describe('WebDAV listing refresher', () => {
  test('re-reads every folder once, parents before children, at the set pace', async () => {
    const refreshed: string[] = [];
    const waits: number[] = [];
    const n = await sweepOnce(
      { name: 't', mountPath: '/m', refreshDir: async (rel) => { refreshed.push(rel); return true; } },
      { perSec: 4, readdir, wait: async (ms) => { waits.push(ms); await new Promise((r) => setTimeout(r, ms)); }, concurrency: 1 },
    );
    expect(refreshed).toEqual(['', 'movies', 'tvs', 'movies/Up (2009)', 'tvs/Bluey', 'tvs/Bluey/Season 1']);
    expect(n).toBe(6);
    expect(waits.every((w) => w > 200 && w <= 250)).toBe(true);
  });

  test('keeps going when a folder fails, and respects the depth limit', async () => {
    const refreshed: string[] = [];
    await sweepOnce(
      { name: 't', mountPath: '/m', refreshDir: async (rel) => { refreshed.push(rel); if (rel === 'movies') throw new Error('429'); return true; } },
      { perSec: 0, maxDepth: 1, readdir, concurrency: 1 },
    );
    expect(refreshed).toEqual(['', 'movies', 'tvs']);
  });
});

describe('changes at the source', () => {
  test('a folder whose contents changed is reported once', async () => {
    const t2: Record<string, string[]> = { ...tree };
    const changed: string[] = [];
    await sweepOnce(
      { name: 't', mountPath: '/m', onChanged: (rel) => changed.push(rel),
        refreshDir: async (rel) => { if (rel === 'tvs/Bluey') t2['/m/tvs/Bluey'] = ['Season 1', 'Season 2']; return true; } },
      { perSec: 0, readdir: async (p: string) => (t2[p] || []).map((name) => ({ name, isDirectory: () => !name.includes('.txt') })) as any },
    );
    expect(changed).toEqual(['tvs/Bluey']);
  });
});

describe('refresher concurrency', () => {
  test('keeps several slow folders in flight and still reads every one', async () => {
    let inFlight = 0, peak = 0; const refreshed: string[] = [];
    const n = await sweepOnce(
      { name: 't', mountPath: '/m', refreshDir: async (rel) => { inFlight++; peak = Math.max(peak, inFlight); await new Promise((r) => setTimeout(r, 30)); inFlight--; refreshed.push(rel); return true; } },
      { perSec: 0, readdir, concurrency: 3 },
    );
    expect(n).toBe(6);
    expect(refreshed.sort()).toEqual(['', 'movies', 'movies/Up (2009)', 'tvs', 'tvs/Bluey', 'tvs/Bluey/Season 1']);
    expect(peak).toBeGreaterThan(1);
  });
});
