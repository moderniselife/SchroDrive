import { describe, it, expect } from 'bun:test';
import { startingFiles, prewarmPass, inScope, prewarmScope, cacheHasRoom, PREWARM_REFRESH_DAYS } from '../../../src/services/startWarmer';

const movie = (file: string, addedAt = 1) => ({ addedAt, Media: [{ Part: [{ file }] }] });
const ep = (show: string, s: number, e: number, file: string, addedAt = 1) => ({ grandparentRatingKey: show, parentIndex: s, index: e, addedAt, Media: [{ Part: [{ file }] }] });
const DAY = 24 * 60 * 60 * 1000;

describe('start warmer', () => {
  it('picks every movie and each show\'s first regular episode, newest first', () => {
    const files = startingFiles(
      [movie('/m/old.mkv', 1), movie('/m/new.mkv', 9)],
      [ep('A', 2, 1, '/a/s2e1.mkv', 5), ep('A', 1, 3, '/a/s1e3.mkv', 5), ep('A', 1, 2, '/a/s1e2.mkv', 5), ep('A', 0, 1, '/a/special.mkv', 5), ep('B', 1, 1, '/b/s1e1.mkv', 7)],
    );
    expect(files).toEqual(['/m/new.mkv', '/b/s1e1.mkv', '/a/s1e2.mkv', '/m/old.mkv']);
  });

  it('only touches WebDAV mounts by default', () => {
    expect(prewarmScope(undefined)).toBe('webdav');
    expect(prewarmScope('off')).toBe('off');
    expect(prewarmScope('all')).toBe('all');
    expect(inScope('/mnt/sd/webdav/971188/movies/x.mkv', 'webdav', '/mnt/sd')).toBe(true);
    expect(inScope('/mnt/sd/rd/movies/x.mkv', 'webdav', '/mnt/sd')).toBe(false);
    expect(inScope('/mnt/sd/rd/movies/x.mkv', 'all', '/mnt/sd')).toBe(true);
  });

  it('warms each file once, skips fresh ones, resumes from saved progress', async () => {
    const warmed: string[] = [];
    const progress = { warmedAt: { '/p/b.mkv': 1000 * DAY - DAY } as Record<string, number> };
    const n = await prewarmPass({
      files: async () => ['/p/a.mkv', '/p/b.mkv', '/p/c.mkv'],
      toLocal: (p) => '/mnt/sd/webdav/x' + p,
      warm: async (f) => { warmed.push(f); },
      hasRoom: () => true, streaming: async () => false, sleep: async () => {}, save: () => {}, progress,
      now: () => 1000 * DAY, scope: 'webdav', mountBase: '/mnt/sd',
    });
    expect(n).toBe(2);
    expect(warmed).toEqual(['/mnt/sd/webdav/x/p/a.mkv', '/mnt/sd/webdav/x/p/c.mkv']);
    // a later pass inside the refresh window does nothing
    const again = await prewarmPass({ files: async () => ['/p/a.mkv', '/p/b.mkv', '/p/c.mkv'], toLocal: (p) => '/mnt/sd/webdav/x' + p, warm: async (f) => { warmed.push(f); }, hasRoom: () => true, streaming: async () => false, sleep: async () => {}, save: () => {}, progress, now: () => 1000 * DAY + DAY, scope: 'webdav', mountBase: '/mnt/sd' });
    expect(again).toBe(0);
    // ...and re-reads after PREWARM_REFRESH_DAYS so rclone keeps them
    const later = await prewarmPass({ files: async () => ['/p/a.mkv'], toLocal: (p) => '/mnt/sd/webdav/x' + p, warm: async () => {}, hasRoom: () => true, streaming: async () => false, sleep: async () => {}, save: () => {}, progress, now: () => 1000 * DAY + (PREWARM_REFRESH_DAYS + 1) * DAY, scope: 'webdav', mountBase: '/mnt/sd' });
    expect(later).toBe(1);
    expect(Object.keys(progress.warmedAt)).toEqual(['/p/a.mkv']); // forgets titles Plex no longer has
  });

  it('stops when the cache disk fills and sends unreadable files to Plex', async () => {
    let room = 2; const repaired: string[] = [];
    const n = await prewarmPass({
      files: async () => ['/p/a.mkv', '/p/bad.mkv', '/p/c.mkv'],
      toLocal: (p) => '/mnt/sd/webdav/x' + p,
      warm: async (f) => { if (f.endsWith('bad.mkv')) throw Object.assign(new Error('io'), { code: 'EIO' }); },
      hasRoom: () => room-- > 0, streaming: async () => false, sleep: async () => {}, save: () => {}, progress: { warmedAt: {} },
      repair: async (f) => { repaired.push(f); return true; }, scope: 'webdav', mountBase: '/mnt/sd',
    });
    expect(n).toBe(1);
    expect(repaired).toEqual(['/p/bad.mkv']);
  });

  it('measures free space on the cache disk', () => {
    expect(cacheHasRoom('/x', () => ({ bavail: 900, blocks: 1000, bsize: 1024 ** 3 }))).toBe(true);
    expect(cacheHasRoom('/x', () => ({ bavail: 100, blocks: 1000, bsize: 1024 ** 3 }))).toBe(false);
    expect(cacheHasRoom('/x', () => ({ bavail: 40, blocks: 50, bsize: 1024 ** 3 }))).toBe(false);
    expect(cacheHasRoom('/x', () => { throw new Error('nope'); })).toBe(true);
  });
});

describe('start warmer cache budget', () => {
  it('reads rclone sizes', async () => {
    const { sizeToBytes, mountKey } = await import('../../../src/services/startWarmer');
    expect(sizeToBytes('50G')).toBe(50 * 1024 ** 3);
    expect(sizeToBytes('2T')).toBe(2 * 1024 ** 4);
    expect(sizeToBytes('512M')).toBe(512 * 1024 ** 2);
    expect(sizeToBytes('lots')).toBeNull();
    expect(mountKey('/mnt/sd/webdav/971188/movies/x.mkv', '/mnt/sd')).toBe('webdav/971188');
    expect(mountKey('/mnt/sd/realdebrid/movies/x.mkv', '/mnt/sd')).toBe('realdebrid');
  });

  it('stops warming a mount once its share of the cache is used', async () => {
    const warmed: string[] = [];
    const n = await prewarmPass({
      files: async () => ['/a.mkv', '/b.mkv', '/c.mkv', '/d.mkv'],
      toLocal: (p) => '/mnt/sd/webdav/x' + p,
      warm: async (f) => { warmed.push(f); },
      hasRoom: () => true, streaming: async () => false, sleep: async () => {}, save: () => {},
      progress: { warmedAt: { '/a.mkv': Date.now() }, mountOf: { '/a.mkv': 'webdav/x' } }, scope: 'webdav', mountBase: '/mnt/sd',
      budget: () => 2, concurrency: 1,
    });
    expect(n).toBe(1); // /a already held, one more fits
    expect(warmed).toEqual(['/mnt/sd/webdav/x/b.mkv']);
  });
});

describe('start warmer and playback', () => {
  it('waits while someone is watching', async () => {
    let watching = 2; const slept: number[] = []; let clock = 0;
    const n = await prewarmPass({
      files: async () => ['/a.mkv'], toLocal: (p) => '/mnt/sd/webdav/x' + p, warm: async () => {},
      hasRoom: () => true, save: () => {}, progress: { warmedAt: {} }, scope: 'webdav', mountBase: '/mnt/sd',
      streaming: async () => watching-- > 0, sleep: async (ms) => { slept.push(ms); clock += ms; }, now: () => 1e12 + clock,
    });
    expect(n).toBe(1);
    expect(slept.filter((ms) => ms === 60_000).length).toBe(2);
  });
});

describe('start warmer memory', () => {
  it('keeps only what it needs from each Plex item', async () => {
    const { compactItem } = await import('../../../src/services/startWarmer');
    const big = { addedAt: 5, grandparentRatingKey: 'A', parentIndex: 1, index: 2, summary: 'x'.repeat(5000), Media: [{ bitrate: 1, Part: [{ file: '/a.mkv', Stream: [1, 2, 3] }] }] };
    expect(compactItem(big)).toEqual({ addedAt: 5, grandparentRatingKey: 'A', parentIndex: 1, index: 2, Media: [{ Part: [{ file: '/a.mkv' }] }] });
    const { headBytesFor } = await import('../../../src/services/cacheWarmer');
    const MB = 1024 * 1024;
    expect(headBytesFor(1500 * MB, 3600_000)).toBe(16 * MB); // 1080p web: 16 MB is plenty
    expect(headBytesFor(60000 * MB, 7200_000)).toBe(96 * MB); // 4K remux: capped
    expect(Math.round(headBytesFor(10000 * MB, 3600_000) / MB)).toBe(83); // ~30 s of a high-bitrate file
    expect(headBytesFor(5 * MB)).toBe(16 * MB);
    expect(compactItem({ title: 'no file' })).toBeNull();
  });
});
