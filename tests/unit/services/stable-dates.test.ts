import { describe, expect, test } from 'bun:test';
import { torrentModified, folderModified, WebDAVBridge } from '../../../src/services/webdavBridge';
import { registry } from '../../../src/providers';

describe('listing dates', () => {
  test('a torrent always reports the date it was added', () => {
    const t = { modified: Date.UTC(2026, 5, 6, 10) };
    expect(torrentModified(t)).toBe('Sat, 06 Jun 2026 10:00:00 GMT');
    expect(torrentModified(t)).toBe(torrentModified(t));
    expect(torrentModified({})).toBe('Sat, 01 Jan 2000 00:00:00 GMT');
  });

  test('a folder reports its newest torrent, or the last add/remove if later', () => {
    const dirs = [{ modified: Date.UTC(2026, 0, 1) }, { modified: Date.UTC(2026, 5, 1) }];
    expect(folderModified(dirs)).toBe(new Date(Date.UTC(2026, 5, 1)).toUTCString());
    expect(folderModified(dirs, Date.UTC(2026, 11, 7))).toBe(new Date(Date.UTC(2026, 11, 7)).toUTCString());
  });

  test('removing a torrent moves the folder date forward', () => {
    const b = new WebDAVBridge({ provider: 'realdebrid', port: 0 } as any) as any;
    b.noteListing([{ name: 'a', modified: 1 }, { name: 'b', modified: 2 }]);
    expect(b.listingChangedAt).toBe(0);
    b.noteListing([{ name: 'a', modified: 1 }]);
    expect(b.listingChangedAt).toBeGreaterThan(0);
  });

  test('Real-Debrid and TorBox torrents carry their added date', () => {
    const rd = registry.get('realdebrid') as any;
    const tb = registry.get('torbox') as any;
    expect(rd.rawTorrentsToDirs([{ id: 1, filename: 'X', progress: 100, added: '2026-06-06T10:00:00.000Z' }])[0].modified).toBe(Date.UTC(2026, 5, 6, 10));
    expect(tb.rawTorrentsToDirs([{ id: 1, name: 'X', download_finished: true, created_at: '2026-06-06T10:00:00Z', files: [] }])[0].modified).toBe(Date.UTC(2026, 5, 6, 10));
  });
});
