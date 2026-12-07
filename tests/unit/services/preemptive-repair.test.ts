import { describe, expect, test } from 'bun:test';
import { findStalledTorrents } from '../../../src/services/deadScanner';
import { TorBoxProvider, torboxProgressPercent } from '../../../src/providers/torbox';

const MIN = 60_000;

describe('TorBox progress', () => {
  test('is converted from a fraction to a percentage', () => {
    expect(torboxProgressPercent({ progress: 1 })).toBe(100);
    expect(torboxProgressPercent({ progress: 0.5 })).toBe(50);
    expect(torboxProgressPercent({ progress: 0, download_finished: true })).toBe(100);
    expect(torboxProgressPercent({})).toBe(0);
  });

  test('a finished download is neither stalled nor dead', () => {
    const provider = new TorBoxProvider() as any;
    const list = provider.normaliseTorrents([
      { id: 1, hash: 'done', progress: 1, download_finished: true, download_state: 'stalled (no seeds)' },
    ]);
    expect(list[0].progress).toBe(100);
    expect(provider.isTorrentDead(list[0])).toBe(false);
    expect(findStalledTorrents('tb-done', list, 30, 0)).toEqual([]);
    expect(findStalledTorrents('tb-done', list, 30, 60 * MIN)).toEqual([]);
  });
});

describe('findStalledTorrents', () => {
  const t = (progress: number, id = '1') => ({ id, progress, raw: { hash: 'abc' } });

  test('leaves a download that is still advancing', () => {
    expect(findStalledTorrents('a', [t(10)], 30, 0)).toEqual([]);
    expect(findStalledTorrents('a', [t(40)], 30, 40 * MIN)).toEqual([]);
    expect(findStalledTorrents('a', [t(70)], 30, 80 * MIN)).toEqual([]);
  });

  test('returns a stuck download once, even after it gets a new ID', () => {
    findStalledTorrents('b', [t(10)], 30, 0);
    expect(findStalledTorrents('b', [t(10)], 30, 29 * MIN)).toEqual([]);
    expect(findStalledTorrents('b', [t(10)], 30, 31 * MIN)).toHaveLength(1);
    expect(findStalledTorrents('b', [t(10, '2')], 30, 90 * MIN)).toEqual([]);
  });
});
