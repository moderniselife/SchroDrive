/**
 * E2E tests for moving over from Deluge. The config folder is laid out as Deluge 2.2 writes it
 * (field names and types taken from a real one).
 */

import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { randomBytes } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { config } from '../../../src/core/config';
import { importDeluge, mapPath } from '../../../src/services/delugeImport';
import { listLocal, localStatus, removeLocal, startLocalTorrents, stopLocalTorrents } from '../../../src/services/localTorrents';
import { ENGINE, bencode, makeTorrent, startTracker, until } from './swarm';

setDefaultTimeout(60_000);

test('paths are mapped only inside the folder they belong to', () => {
  expect(mapPath('/downloads/tv/a', '/downloads', '/mnt/media/dl')).toBe('/mnt/media/dl/tv/a');
  expect(mapPath('/downloads', '/downloads/', '/mnt/dl')).toBe('/mnt/dl');
  expect(mapPath('/downloads2/a', '/downloads', '/mnt/dl')).toBe('/downloads2/a');
  expect(mapPath('/downloads/a')).toBe('/downloads/a');
});

describe.skipIf(!ENGINE)('import from Deluge', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'schrodrive-deluge-'));
  const cfg = path.join(root, 'deluge');
  const real = path.join(root, 'media');
  const saved = { ...config };
  const o = { config: cfg, from: '/downloads', to: real };
  const resume: Record<string, Buffer> = {};
  const T: Record<string, ReturnType<typeof makeTorrent>> = {};
  let tracker: Awaited<ReturnType<typeof startTracker>>;
  let before: string;

  const add = (name: string, files: Record<string, Buffer>, extra: object = {}, isPrivate = false, onDisk = files) => {
    const t = makeTorrent(name, files, 'http://127.0.0.1:1/old-passkey', isPrivate);
    T[name] = t;
    fs.writeFileSync(path.join(cfg, 'state', `${t.hash}.torrent`), t.file);
    for (const [n, b] of Object.entries(onDisk)) {
      const at = path.join(real, name, n);
      fs.mkdirSync(path.dirname(at), { recursive: true });
      fs.writeFileSync(at, b);
    }
    resume[t.hash] = bencode({
      name, save_path: '/downloads', added_time: 1_700_000_000, completed_time: 1_700_000_500, paused: 0, auto_managed: 1,
      total_uploaded: 0, seeding_time: 0, trackers: [[tracker.url]], ...extra,
    } as any);
  };
  const tree = (dir: string) => fs.readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((f) => f.isFile()).map((f) => { const p = path.join(f.parentPath, f.name); return `${p} ${Bun.hash(fs.readFileSync(p))}`; }).sort().join('\n');
  const local = async (name: string) => (await listLocal()).find((t) => t.hash === T[name].hash)!;

  beforeAll(async () => {
    Object.assign(config, {
      mountBase: path.join(root, 'mnt'), dbPath: path.join(root, 'db', 'x.db'), localTorrentsEnabled: true, localTorrentsBin: ENGINE,
      localTorrentsDir: '', localTorrentsStateDir: '', localTorrentsApiPort: 18397, localTorrentsPort: 18497, localTorrentsDht: false,
      localTorrentsMinFreeGb: 0, localTorrentsRatio: -1, localTorrentsSeedMinutes: -1,
    });
    tracker = await startTracker();
    fs.mkdirSync(path.join(cfg, 'state'), { recursive: true });
    const show = { 'e1.mkv': randomBytes(150_000), 'sub/e2.mkv': randomBytes(90_000) };
    add('Private.Show', show, {
      total_uploaded: 480_000, total_downloaded: 240_000, seeding_time: 86_400, mapped_files: ['Private.Show/Episode One.mkv', 'Private.Show/sub/e2.mkv'],
    }, true, { 'Episode One.mkv': show['e1.mkv'], 'sub/e2.mkv': show['sub/e2.mkv'], 'my notes.txt': Buffer.from('keep me') });
    add('Paused.Film', { 'a.mkv': randomBytes(70_000) }, { paused: 1, auto_managed: 0 });
    add('Queued.Film', { 'a.mkv': randomBytes(70_000) }, { paused: 1, auto_managed: 1 });
    add('Half.Film', { 'a.mkv': randomBytes(70_000) }, { completed_time: 0 });
    add('Gone.Film', { 'a.mkv': randomBytes(70_000) }, {}, false, {});
    const some = { 'want.mkv': randomBytes(131_072), 'skip.mkv': randomBytes(65_536) };
    add('Some.Files', some, { file_priority: [4, 0] }, false, { 'want.mkv': some['want.mkv'] });
    fs.writeFileSync(path.join(cfg, 'state', 'torrents.fastresume'), bencode(resume));
    fs.writeFileSync(path.join(cfg, 'label.conf'), JSON.stringify({ file: 1, format: 1 }) + JSON.stringify({ labels: { tv: {} }, torrent_labels: { [T['Private.Show'].hash]: 'tv' } }, null, 4));
    before = tree(root);
    startLocalTorrents();
    await until(() => localStatus().catch(() => null));
  });

  afterAll(async () => {
    await stopLocalTorrents();
    tracker.close();
    Object.assign(config, saved);
    fs.rmSync(root, { recursive: true, force: true });
  });

  test('a dry run says what would happen and does nothing', async () => {
    const results = Object.fromEntries((await importDeluge({ ...o, dryRun: true })).map((r) => [r.name, r.result]));
    expect(results).toEqual({
      'Private.Show': 'ready', 'Paused.Film': 'ready', 'Queued.Film': 'ready', 'Some.Files': 'ready', 'Half.Film': 'unfinished', 'Gone.Film': 'missing',
    });
    expect(await listLocal()).toEqual([]);
  });

  test('waits for Deluge to be stopped', async () => {
    fs.writeFileSync(path.join(cfg, 'deluged.pid'), '7;58846');
    await expect(importDeluge(o)).rejects.toThrow('still running');
    fs.rmSync(path.join(cfg, 'deluged.pid'));
  });

  test('seeds the same files with their totals, label and trackers', async () => {
    const results = await importDeluge(o);
    expect(results.filter((r) => r.result === 'imported').length).toBe(4);
    const show = await until(async () => { const t = await local('Private.Show'); return t.state === 'seeding' && t; });
    expect(show).toMatchObject({ category: 'tv', private: true, uploaded: 480_000, downloaded: 240_000, tracker: '127.0.0.1', ratio: 2, added_at: 1_700_000_000, imported: true, path: path.join(real, 'Private.Show') });
    expect(show.seeded_secs).toBeGreaterThanOrEqual(86_400);
    // The same data on disk, not a copy
    expect(fs.statSync(path.join(real, 'Private.Show', 'Episode One.mkv')).nlink).toBe(2);
    // Deluge's tracker, not the one in the .torrent file, and nothing counted as downloaded
    await until(() => tracker.seen.length >= 3);
    expect(tracker.seen.every((a) => a.downloaded === 0 && a.left === 0)).toBe(true);
  });

  test('keeps paused ones paused, starts queued ones, and leaves skipped files alone', async () => {
    expect((await local('Paused.Film')).state).toBe('paused');
    await until(async () => (await local('Queued.Film')).state === 'seeding');
    await until(async () => (await local('Some.Files')).state === 'seeding');
    expect(fs.existsSync(path.join(real, 'Some.Files', 'skip.mkv'))).toBe(false);
  });

  test("changes nothing of Deluge's, and importing again adds nothing", async () => {
    const mine = tree(root).split('\n').filter((l) => l.startsWith(cfg) || l.startsWith(real)).join('\n');
    expect(mine).toBe(before);
    expect((await importDeluge(o)).filter((r) => r.result === 'already').length).toBe(4);
    expect(fs.readdirSync(path.join(root, 'mnt', 'local', 'library'))).toEqual([]);
  });

  test('removing one keeps its files, or deletes only its own', async () => {
    await removeLocal(T['Queued.Film'].hash, false);
    expect(fs.existsSync(path.join(real, 'Queued.Film', 'a.mkv'))).toBe(true);
    await removeLocal(T['Private.Show'].hash, true);
    expect(fs.readdirSync(path.join(real, 'Private.Show'))).toEqual(['my notes.txt']);
    await removeLocal(T['Paused.Film'].hash, true);
    expect(fs.existsSync(path.join(real, 'Paused.Film'))).toBe(false);
    expect(fs.existsSync(real)).toBe(true);
  });
});
