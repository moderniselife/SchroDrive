/** The bouncer: which downloads leave a debrid service, and that the rest stay. */

import { describe, expect, test } from 'bun:test';
import type { TorrentInfo } from '../../../src/providers';
import { bounce, findStuck } from '../../../src/services/bouncer';
import { debridVerdict } from '../../../src/services/localFallback';

const MIN = 60_000;
const t = (id: string, raw: object, o: Partial<TorrentInfo> = {}): TorrentInfo => ({ id, name: id, status: 'downloading', progress: 0, bytes: 1, files: [], raw: { hash: id, ...raw }, ...o });
/** The minute at which it is thrown out, looking every two minutes for ten hours; null if never. */
function outAt(at: (minute: number) => TorrentInfo): number | null {
  const seen = new Map();
  for (let m = 0; m <= 600; m += 2) if (findStuck([at(m)], seen, 20, m * MIN).length) return m;
  return null;
}

describe('findStuck', () => {
  test('nobody seeds it: 20 minutes', () => expect(outAt(() => t('a', { seeders: 0, speed: 0 }))).toBe(20));
  test('the service does not say: an hour', () => expect(outAt(() => t('a', {}))).toBe(60));
  test('has part of its files: two hours', () => expect(outAt(() => t('a', { seeders: 0 }, { progress: 40 }))).toBe(120));
  test('one seeder, however slow: never', () => expect(outAt(() => t('a', { seeders: 1, speed: 0 }))).toBeNull());
  test('progress without a seeder count: never', () => expect(outAt((m) => t('a', {}, { progress: Math.floor(m / 30) }))).toBeNull());
  test('a seeder that comes by starts the clock again', () => expect(outAt((m) => t('a', { seeders: m === 10 ? 1 : 0 }))).toBe(30));
  test('put back under another id by a repair, it does not start over', () => expect(outAt((m) => t(`id${m}`, { hash: 'same', seeders: 0 }))).toBe(20));
  test('its own waiting line, processing and finished ones are left alone', () => {
    for (const status of ['queued', 'waiting_files_selection', 'compressing', 'uploading', 'seeding', 'In Queue', 'paused']) expect(outAt(() => t('a', { seeders: 0 }, { status }))).toBeNull();
    expect(outAt(() => t('a', { seeders: 0 }, { progress: 100 }))).toBeNull();
  });
});

test('a round removes only the stuck ones, and decides nothing on an old list', async () => {
  const gone: string[] = [];
  let limited = false;
  let limitOnList = false;
  const p = {
    id: 'fake', displayName: 'Fake', isRateLimited: () => limited, isTorrentDead: (x: TorrentInfo) => x.status === 'error',
    listTorrents: async () => { limited = limitOnList; return [t('dead', { seeders: 0 }), t('good', { seeders: 4 }), t('broken', { seeders: 0 }, { status: 'error' })]; },
    deleteTorrent: async (id: string) => { gone.push(id); },
  };
  await bounce(p, 0);
  limitOnList = true;
  await bounce(p, 30 * MIN);
  expect(gone).toEqual([]);
  limited = limitOnList = false;
  await bounce(p, 31 * MIN);
  expect(gone).toEqual(['dead']);
});

test('one that every service gave up on is not taken for one that somebody deleted', async () => {
  expect((await debridVerdict([], () => undefined)).kind).toBe('waiting');
});
