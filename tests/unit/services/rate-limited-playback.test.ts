import { afterEach, describe, expect, test } from 'bun:test';
import { WebDAVBridge } from '../../../src/services/webdavBridge';
import { registry } from '../../../src/providers';
import { rateLimiter } from '../../../src/core/rateLimiter';

const rd = registry.get('realdebrid') as any;
const originalFetch = rd.fetchTorrentFiles;
const originalLimited = rateLimiter.isRateLimited;
afterEach(() => {
  rd.fetchTorrentFiles = originalFetch;
  rateLimiter.isRateLimited = originalLimited;
});

const bridge = () => new WebDAVBridge({ provider: 'realdebrid', port: 0 } as any) as any;
const dir = (id: string) => ({ id, name: id, files: [] }) as any;
const unique = () => `t-${Date.now()}-${Math.random()}`;

describe('Real-Debrid file lists', () => {
  test('are fetched once and survive a restart', async () => {
    let calls = 0;
    rd.fetchTorrentFiles = async () => { calls++; return [{ id: '1', name: 'a.mkv', size: 1, linkIndex: 0 }]; };
    const id = unique();
    await bridge().getFilesForTorrent(dir(id));
    const again = await bridge().getFilesForTorrent(dir(id));
    expect(calls).toBe(1);
    expect(again[0].name).toBe('a.mkv');
  });

  test('an empty answer during a rate limit is not remembered', async () => {
    rateLimiter.isRateLimited = () => true;
    rd.fetchTorrentFiles = async () => [];
    const b = bridge();
    const id = unique();
    expect(await b.getFilesForTorrent(dir(id))).toEqual([]);

    rateLimiter.isRateLimited = () => false;
    rd.fetchTorrentFiles = async () => [{ id: '1', name: 'a.mkv', size: 1, linkIndex: 0 }];
    expect(await b.getFilesForTorrent(dir(id))).toHaveLength(1);
  });

  test('an unknown list is reported as unavailable, not as an empty folder', () => {
    rateLimiter.isRateLimited = () => true;
    let status = 0;
    const res = { setHeader() {}, status(code: number) { status = code; return this; }, send() {} };
    expect(bridge().filesUnknown([], res)).toBe(true);
    expect(status).toBe(503);
  });
});
