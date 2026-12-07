import { afterEach, describe, expect, test } from 'bun:test';
import { config } from '../../../src/core/config';
import { repairPlexFile, resetPlexRepair, sectionForPath, recentRepairs, REPAIR_COOLDOWN_MS } from '../../../src/services/plexRepair';
import { warmOnce, resetCacheWarmer, getWarmStatus, isUnreadable } from '../../../src/services/cacheWarmer';

const saved = { url: config.plexUrl, token: config.plexToken };
afterEach(() => { resetPlexRepair(); resetCacheWarmer(); Object.assign(config, { plexUrl: saved.url, plexToken: saved.token }); });
const sections = async () => [
  { key: '1', paths: ['/all/sd/webdav/971188/movies', '/all/sd/realdebrid/movies'] },
  { key: '11', paths: ['/all/sd/webdav/971188/tvs'] },
];

describe('Plex folder repair', () => {
  test('finds the library a file belongs to', () => {
    expect(sectionForPath('/all/sd/webdav/971188/tvs/Bluey/Season 1/e1.mkv', [{ key: '11', paths: ['/all/sd/webdav/971188/tvs'] }])).toBe('11');
    expect(sectionForPath('/all/sd/webdav/971188/tvs2/x.mkv', [{ key: '11', paths: ['/all/sd/webdav/971188/tvs'] }])).toBeNull();
  });

  test('asks Plex to rescan the folder once, then cools down', async () => {
    Object.assign(config, { plexUrl: 'http://plex:32400', plexToken: 't' });
    const urls: string[] = [];
    const req = async (u: string) => { urls.push(u); };
    const f = '/all/sd/webdav/971188/tvs/Fairy Tail/Season 8/e9.mkv';
    expect(await repairPlexFile(f, 'ENOENT', 1000, req, sections)).toBe(true);
    expect(urls[0]).toBe('http://plex:32400/library/sections/11/refresh?path=%2Fall%2Fsd%2Fwebdav%2F971188%2Ftvs%2FFairy%20Tail%2FSeason%208');
    expect(await repairPlexFile(f, 'ENOENT', 2000, req, sections)).toBe(false);
    expect(await repairPlexFile(f, 'ENOENT', 1000 + REPAIR_COOLDOWN_MS + 1, req, sections)).toBe(true);
    expect(recentRepairs()[0].file).toBe(f);
  });
});

describe('warm-up spot checks', () => {
  test('an unreadable file is sent for repair; a slow one is not', () => {
    expect(isUnreadable({ code: 'ENOENT' })).toBe(true);
    expect(isUnreadable({ code: 'EIO' })).toBe(true);
    expect(isUnreadable({ code: 'ETIMEDOUT' })).toBe(false);
  });

  test('warms, spot-checks, and repairs what fails', async () => {
    const repaired: string[] = [];
    const n = await warmOnce(
      async () => ['/p/a.mkv', '/p/gone.mkv'],
      (p) => (p === '/p/notmounted.mkv' ? null : `/m${p}`),
      async (f) => { if (f.includes('gone')) throw Object.assign(new Error('x'), { code: 'ENOENT' }); },
      () => 1,
      async () => ['/p/r1.mkv', '/p/broken.mkv', '/p/notmounted.mkv'],
      async (f) => { if (f.includes('broken')) throw Object.assign(new Error('x'), { code: 'EIO' }); },
      async (f) => { repaired.push(f); return true; },
    );
    expect(n).toBe(1);
    expect(repaired).toEqual(['/p/gone.mkv', '/p/broken.mkv', '/p/notmounted.mkv']);
    expect(getWarmStatus()).toMatchObject({ warmed: 1, checked: 1, failed: 3, repaired: 3 });
  });
});
