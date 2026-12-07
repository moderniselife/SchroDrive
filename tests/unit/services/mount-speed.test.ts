import { afterEach, describe, expect, test } from 'bun:test';
import { WebDAVBridge, isRangeOrMountRead } from '../../../src/services/webdavBridge';
import { debridMountFlags, rcloneCacheDir } from '../../../src/services/mount';
import { requestPlexHeal, resetPlexHeal, PLEX_HEAL_MIN_INTERVAL_MS, plexAutoUpdateWarning } from '../../../src/services/plexHeal';
import { config } from '../../../src/core/config';

const saved = { ...config };
afterEach(() => {
  Object.assign(config, saved);
  resetPlexHeal();
});

describe('unavailable files', () => {
  test('rclone and range reads get a retryable error, not the fallback video', () => {
    expect(isRangeOrMountRead({ headers: { 'user-agent': 'rclone/v1.76.0' } })).toBe(true);
    expect(isRangeOrMountRead({ headers: { range: 'bytes=1048576-2097151' } })).toBe(true);
    expect(isRangeOrMountRead({ headers: { 'user-agent': 'VLC/3.0', range: 'bytes=0-' } })).toBe(false);
    expect(isRangeOrMountRead({ headers: {} })).toBe(false);
  });
});

describe('listing changes', () => {
  const bridge = () => new WebDAVBridge({ provider: 'realdebrid', port: 0 } as any) as any;
  const dirs = (...names: string[]) => names.map((name) => ({ id: name, name, files: [] }));

  test('fire only when torrents are added or removed', () => {
    const b = bridge();
    let fired = 0;
    b.onListingChanged = () => fired++;
    b.noteListing(dirs('a', 'b'));
    expect(fired).toBe(0); // first listing is the baseline
    b.noteListing(dirs('b', 'a'));
    expect(fired).toBe(0);
    b.noteListing(dirs('a', 'b', 'c'));
    expect(fired).toBe(1);
    b.noteListing(dirs('a', 'c'));
    expect(fired).toBe(2);
  });

  test('an empty listing (rate limit, outage) is not a change', () => {
    const b = bridge();
    let fired = 0;
    b.onListingChanged = () => fired++;
    b.noteListing(dirs('a'));
    b.noteListing([]);
    b.noteListing(dirs('a'));
    expect(fired).toBe(0);
  });
});

describe('debrid mount flags', () => {
  test('use a persistent cache in the data folder and keep ownership', () => {
    Object.assign(config, { mountOptions: '', dataDir: '/data', mountCacheDir: '', mountUid: 1000, mountGid: 1000, mountVfsCacheMode: 'full' });
    const flags = debridMountFlags('rd:');
    expect(flags).toContain(`--cache-dir=${rcloneCacheDir('rd:')}`);
    expect(rcloneCacheDir('rd:')).toBe('/data/rclone-cache/rd');
    expect(flags).toContain('--uid');
    expect(flags).toContain('--vfs-cache-mode=full');
  });

  test('MOUNT_CACHE_DIR moves the cache to another disk', () => {
    Object.assign(config, { mountOptions: '', dataDir: '/data', mountCacheDir: '/big/cache' });
    expect(debridMountFlags('rd:')).toContain('--cache-dir=/big/cache/rd');
    expect(rcloneCacheDir('webdav-971188:')).toBe('/big/cache/webdav-971188');
  });

  test('a cache dir in the user options wins', () => {
    Object.assign(config, { mountOptions: '--vfs-cache-mode=full --cache-dir=/cache', dataDir: '/data' });
    const flags = debridMountFlags('rd:');
    expect(flags.filter((f) => f.startsWith('--cache-dir'))).toEqual(['--cache-dir=/cache']);
  });

  test('defaults read ahead instead of waiting on every read', () => {
    expect(config.mountBufferSize).not.toBe('0');
    expect(config.mountVfsReadChunkSize).toBe('32M');
  });
});

describe('Plex recovery scan', () => {
  test('runs once, then waits before running again', async () => {
    Object.assign(config, { plexUrl: 'http://plex:32400', plexToken: 't' });
    let scans = 0;
    const refresh = async () => { scans++; };
    expect(await requestPlexHeal('startup', 1_000_000, refresh)).toBe(true);
    expect(await requestPlexHeal('rd recovered', 1_000_000 + 60_000, refresh)).toBe(false);
    expect(await requestPlexHeal('rd recovered', 1_000_000 + PLEX_HEAL_MIN_INTERVAL_MS + 1, refresh)).toBe(true);
    expect(scans).toBe(2);
  });

  test('does nothing without Plex configured', async () => {
    Object.assign(config, { plexUrl: '', plexToken: '' });
    expect(await requestPlexHeal('startup', Date.now(), async () => {})).toBe(false);
  });
});

describe('Plex library settings', () => {
  test('warn when Plex scans on folder changes', () => {
    expect(plexAutoUpdateWarning([{ id: 'FSEventLibraryUpdatesEnabled', value: true }])).toContain('Update my library automatically');
    expect(plexAutoUpdateWarning([{ id: 'FSEventLibraryUpdatesEnabled', value: false }])).toBeNull();
    expect(plexAutoUpdateWarning([])).toBeNull();
  });
});

import { startupHealthy } from '../../../src/services/mount';
describe('startup health', () => {
  test('waits for the mounts, but never past the limit', () => {
    Object.assign(config, { runMount: true });
    expect(startupHealthy(10_000)).toBe(false);
    expect(startupHealthy(151_000)).toBe(true);
    Object.assign(config, { runMount: false });
    expect(startupHealthy(0)).toBe(true);
  });
});
