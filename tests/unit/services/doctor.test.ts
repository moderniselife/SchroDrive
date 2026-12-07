import { describe, expect, test, it } from 'bun:test';
import { accountCheck, daysLeft, plexSettingsChecks, webdavOptionChecks, formatDoctor } from '../../../src/services/doctor';

const NOW = Date.UTC(2026, 11, 7);

describe('doctor', () => {
  test('reads expiry dates as ISO or unix seconds', () => {
    expect(daysLeft('2026-12-17T00:00:00Z', NOW)).toBe(10);
    expect(daysLeft(NOW / 1000 + 86400 * 3, NOW)).toBe(3);
    expect(daysLeft(0, NOW)).toBeNull();
  });

  test('provider accounts: rejected key, no premium, ending soon, fine', () => {
    expect(accountCheck('AllDebrid', 200, false, 0, NOW).status).toBe('fail');
    expect(accountCheck('Real-Debrid', 401, null, null, NOW).summary).toContain('rejected');
    expect(accountCheck('TorBox', 200, true, '2026-12-09T00:00:00Z', NOW).status).toBe('warn');
    expect(accountCheck('TorBox', 200, true, '2027-06-01T00:00:00Z', NOW)).toMatchObject({ status: 'ok' });
    expect(accountCheck('X', 500, null, null, NOW).status).toBe('warn');
  });

  test('Plex settings that put a mounted library at risk', () => {
    const c = plexSettingsChecks([{ id: 'FSEventLibraryUpdatesEnabled', value: true }, { id: 'autoEmptyTrash', value: true }]);
    expect(c.map((x) => x.status)).toEqual(['warn', 'fail']);
    expect(plexSettingsChecks([{ id: 'FSEventLibraryUpdatesEnabled', value: false }]).map((x) => x.status)).toEqual(['ok']);
  });

  test('WebDAV options that stall or trip rate limits', () => {
    const c = webdavOptionChecks('971188', { timeout: '1h', 'vfs-cache-mode': 'minimal' });
    expect(c.map((x) => x.status)).toEqual(['warn', 'warn', 'warn']);
    expect(webdavOptionChecks('971188', { tpslimit: 10, 'dir-cache-time': '168h' })).toEqual([{ area: 'WebDAV "971188"', status: 'ok', summary: 'mount options look right' }]);
  });

  test('the report lists problems first, with what to do', () => {
    const text = formatDoctor([{ area: 'A', status: 'ok', summary: 'fine' }, { area: 'B', status: 'fail', summary: 'broken', fix: 'do this' }]);
    expect(text.split('\n')[0]).toBe('[FAIL] B: broken');
    expect(text).toContain('-> do this');
    expect(text).toContain('1 problem(s), 0 warning(s)');
  });
});

describe('stacked mounts', () => {
  it('flags a file mounted again and again', async () => {
    const { stackedMountCheck } = await import('../../../src/services/doctor');
    const line = (p: string) => `1 2 0:1 / ${p} ro - ext4 /dev/x rw`;
    const many = Array.from({ length: 16 }, () => line('/data/webdav.json')).join('\n');
    const c = stackedMountCheck([line('/'), line('/data'), many].join('\n'));
    expect(c[0].status).toBe('fail');
    expect(c[0].summary).toContain('/data/webdav.json is mounted 16 times');
    expect(stackedMountCheck([line('/'), line('/data')].join('\n'))).toEqual([]);
  });
});

describe('stuck TorBox downloads', () => {
  it('lists torrents that never finished after two days', async () => {
    const { stuckTorboxCheck } = await import('../../../src/services/doctor');
    const now = Date.UTC(2026, 11, 8);
    const c = stuckTorboxCheck([
      { name: 'Old stuck', download_finished: false, created_at: '2026-12-01T00:00:00Z' },
      { name: 'Just added', download_finished: false, created_at: '2026-12-07T20:00:00Z' },
      { name: 'Done', download_finished: true, created_at: '2026-11-01T00:00:00Z' },
    ], now);
    expect(c[0].summary).toContain('1 torrent(s)');
    expect(c[0].summary).toContain('Old stuck');
    expect(stuckTorboxCheck([], now)).toEqual([]);
  });
});
