import { describe, expect, test } from 'bun:test';
import { etaOf, fromDebrid, fromLocal, fromQueue, recent, stateOf } from '../../../src/services/progressFeed';

const rd = { id: 'realdebrid', displayName: 'Real-Debrid' };

describe('progress feed', () => {
  test('provider words become five states', () => {
    expect(stateOf('waiting_files_selection', 0)).toBe('queued');
    expect(stateOf('queued', 0)).toBe('queued');
    expect(stateOf('downloading', 40)).toBe('downloading');
    expect(stateOf('downloaded', 100)).toBe('finished');
    expect(stateOf('dead', 10)).toBe('failed');
    expect(stateOf('magnet_error', 0)).toBe('failed');
    expect(stateOf('whatever', 100)).toBe('finished');
  });

  test('time left needs a moving download', () => {
    expect(etaOf(1000, 50, 100)).toBe(5);
    expect(etaOf(1000, 50, 0)).toBeNull();
    expect(etaOf(1000, 100, 100)).toBeNull();
  });

  test('a debrid torrent keeps its provider and speed', () => {
    const i = fromDebrid(rd, { name: 'Show.S01.1080p', status: 'downloading', progress: 25, bytes: 4_000_000_000, addedAt: new Date('2026-12-20T10:00:00Z'), raw: { speed: 20_000_000 } });
    expect(i).toMatchObject({ where: 'debrid', providerName: 'Real-Debrid', state: 'downloading', percent: 25, speedBps: 20_000_000, etaSecs: 150 });
    expect(i.addedAt).toBe('2026-12-20T10:00:00.000Z');
    const q = fromDebrid(rd, { name: 'x', status: 'queued', progress: 0, bytes: 10, raw: { speed: 5 } });
    expect(q).toMatchObject({ state: 'queued', speedBps: 0, etaSecs: null });
  });

  test('seeders are the provider\'s own count, and only while they matter', () => {
    const of = (status: string, raw: any, progress = 0) => fromDebrid(rd, { name: 'x', status, progress, bytes: 10, raw }).seeders;
    expect(of('downloading', { seeders: 0 })).toBe(0);
    expect(of('stalled (no seeds)', { seeds: 0 })).toBe(0);
    expect(of('downloading', { seeds: 7 })).toBe(7);
    expect(of('downloading', {})).toBeNull();
    expect(of('downloaded', { seeders: 3 }, 100)).toBeNull();
  });

  test('one in the provider\'s own queue can be started', () => {
    expect(fromQueue({ id: 'torbox', displayName: 'TorBox' }, { id: '6336011', name: 'Show', bytes: 0, raw: {} })).toMatchObject({ state: 'queued', startId: '6336011', seeders: null });
    expect(fromDebrid(rd, { name: 'x', status: 'queued', progress: 0, bytes: 1 }).startId).toBeNull();
  });

  test('a local torrent is read from bytes done', () => {
    const i = fromLocal({ name: 'Film', state: 'downloading', size: 1000, done: 250, down_bps: 50, added_at: 1_766_000_000 });
    expect(i).toMatchObject({ where: 'local', state: 'downloading', percent: 25, etaSecs: 15 });
    expect(fromLocal({ name: 'f', state: 'seeding', size: 10, done: 10, down_bps: 0, added_at: 0 }).state).toBe('finished');
    expect(fromLocal({ name: 'f', state: 'disk_full', size: 10, done: 1, down_bps: 0, added_at: 0 }).state).toBe('failed');
  });

  test('old finished torrents are left out, unfinished ones never', () => {
    const now = Date.UTC(2026, 11, 23);
    const mk = (name: string, state: any, addedAt: string) => ({ ...fromLocal({ name, state: 'paused', size: 1, done: 0, down_bps: 0, added_at: 0 }), name, state, addedAt });
    const out = recent([mk('old-done', 'finished', '2026-12-01T00:00:00Z'), mk('old-queued', 'queued', '2026-12-01T00:00:00Z'), mk('new-done', 'finished', '2026-12-22T00:00:00Z')], 3, now);
    expect(out.map((i) => i.name)).toEqual(['new-done', 'old-queued']);
  });
});
