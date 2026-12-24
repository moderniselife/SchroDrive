/**
 * E2E tests for local torrents in SchroDrive: debrid first, local when debrid can't, and private
 * torrents never on debrid. The real engine downloads from a second copy of itself.
 */

import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { randomBytes } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { config } from '../../../src/core/config';
import { closeDb, getDb } from '../../../src/core/db';
import { magnetFor, readTorrentFile } from '../../../src/core/torrentFile';
import { registry } from '../../../src/providers';
import { clearTrackedForTests, startArrBridge, stopArrBridge } from '../../../src/services/arrBridge';
import { checkStuck } from '../../../src/services/localFallback';
import { listLocal, localStatus, startLocalTorrents, stopLocalTorrents } from '../../../src/services/localTorrents';
import { ENGINE, Engine, makeTorrent, startTracker, until } from './swarm';

setDefaultTimeout(60_000);

describe.skipIf(!ENGINE)('local torrents in SchroDrive', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'schrodrive-local-'));
  const base = 'http://127.0.0.1:18295/api/v2/torrents';
  const saved = { ...config };
  const sent: string[] = [];
  let refuse = false;
  let status = { status: 'present', torrent: { id: 'd1', name: '', status: 'queued', progress: 0, bytes: 0, files: [] } } as any;
  let tracker: Awaited<ReturnType<typeof startTracker>>;
  let seed: Engine;

  /** A torrent the seed has in full. */
  async function seeded(name: string, isPrivate = false) {
    const data = randomBytes(200_000);
    const t = makeTorrent(name, { [`${name}.mkv`]: data }, tracker.url, isPrivate);
    const dir = path.join(seed.dir, 'data', t.hash);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${name}.mkv`), data);
    await seed.call('POST', '/torrents', { torrent: t.file.toString('base64') });
    await until(async () => (await seed.call('GET', '/torrents')).find((x: any) => x.hash === t.hash)?.state === 'seeding');
    return { ...t, data, magnet: magnetFor(readTorrentFile(t.file)) };
  }
  const upload = (file: Buffer) => {
    const form = new FormData();
    form.set('category', 'radarr');
    form.set('torrents', new Blob([new Uint8Array(file)]), 'x.torrent');
    return fetch(`${base}/add`, { method: 'POST', body: form });
  };
  const info = async (hash: string) => ((await (await fetch(`${base}/info?hashes=${hash}`)).json()) as any[])[0];
  const local = async (hash: string) => (await listLocal()).find((t) => t.hash === hash);

  beforeAll(async () => {
    closeDb();
    Object.assign(config, {
      mountBase: path.join(root, 'mnt'), dbPath: path.join(root, 'db', 'test.db'), arrDownloadsPath: '', arrBridgePort: 18295,
      providers: ['fakedebrid'], addStrategy: 'all', localTorrentsEnabled: true, localTorrentsBin: ENGINE, localTorrentsDir: '',
      localTorrentsStateDir: '', localTorrentsApiPort: 18395, localTorrentsPort: 18495, localTorrentsDht: false, localTorrentsMinFreeGb: 0,
      localTorrentsRatio: -1, localTorrentsSeedMinutes: -1, localFallbackMinutes: 60,
    });
    const add = async (what: string) => {
      sent.push(what);
      if (refuse) throw new Error('not cached');
      return { id: 'd1' };
    };
    registry.register({
      id: 'fakedebrid', displayName: 'Fake', isConfigured: () => true, isRateLimited: () => false, getWaitTime: () => 0,
      addMagnet: (m: string) => add(m), addTorrentFile: (b: Buffer) => add(readTorrentFile(b).hash), listTorrents: async () => [],
      getTorrentStatus: async () => status, deleteTorrent: async () => {},
    } as any);
    tracker = await startTracker();
    seed = new Engine(path.join(root, 'seed'), 18396, 18496);
    seed.start();
    startLocalTorrents();
    await startArrBridge();
    await seed.ready();
    await until(() => localStatus().catch(() => null));
  });

  afterAll(async () => {
    await Promise.all([stopArrBridge(), stopLocalTorrents(), seed.stop()]);
    clearTrackedForTests();
    tracker.close();
    closeDb();
    Object.assign(config, saved);
    fs.rmSync(root, { recursive: true, force: true });
  });

  test('a private .torrent from Radarr is downloaded locally and never reaches debrid', async () => {
    sent.length = 0;
    const t = await seeded('Private.Film.2024', true);
    expect((await upload(t.file)).status).toBe(200);
    const done = await until(async () => { const i = await info(t.hash); return i?.progress === 1 && i; });
    expect(sent).toEqual([]);
    expect(done).toMatchObject({ state: 'uploading', category: 'radarr', size: t.data.length, ratio_limit: -1 });
    expect(done.content_path).toBe(path.join(config.mountBase, 'local', 'library', 'Private.Film.2024'));
    expect(fs.readFileSync(path.join(done.content_path, 'Private.Film.2024.mkv')).equals(t.data)).toBe(true);
  });

  test('pause, resume and delete from *arr work on it', async () => {
    const hash = (await listLocal())[0].hash;
    const post = (what: string, extra = '') => fetch(`${base}/${what}`, { method: 'POST', body: new URLSearchParams(`hashes=${hash}${extra}`) });
    await post('pause');
    expect((await info(hash)).state).toBe('pausedUP');
    await post('resume');
    await until(async () => (await info(hash)).state === 'uploading');
    const { content_path } = await info(hash);
    await post('delete', '&deleteFiles=true');
    expect(await local(hash)).toBeUndefined();
    expect(fs.existsSync(content_path)).toBe(false);
  });

  test('a public torrent goes to debrid, and only there while debrid is getting on with it', async () => {
    sent.length = 0;
    const t = await seeded('Public.Film.2024');
    await upload(t.file);
    await until(() => sent.length);
    expect(sent).toEqual([t.hash.toUpperCase()]);
    expect(await local(t.hash)).toBeUndefined();

    const hour = 3_600_000;
    await until(() => getDb().prepare('SELECT 1 FROM local_fallback').get());
    status.torrent.progress = 40;
    await checkStuck((id) => registry.get(id), Date.now() + 1.1 * hour);
    expect(await local(t.hash)).toBeUndefined();
    // No further an hour later: stuck
    await checkStuck((id) => registry.get(id), Date.now() + 2.2 * hour);
    expect(await local(t.hash)).toBeDefined();
    const done = await until(async () => { const l = await local(t.hash); return l?.path && l; });
    expect(fs.readFileSync(path.join(done.path!, 'Public.Film.2024.mkv')).equals(t.data)).toBe(true);
    await until(async () => (await info(t.hash)).state === 'uploading');
  });

  test('a torrent deleted from debrid is not brought back', async () => {
    const t = await seeded('Deleted.Film.2024');
    await registry.addMagnetWithStrategy(t.magnet, 'Deleted.Film.2024');
    const before = status;
    status = { status: 'missing' };
    await checkStuck((id) => registry.get(id), Date.now() + 7_200_000);
    status = before;
    expect(await local(t.hash)).toBeUndefined();
    expect(getDb().prepare('SELECT 1 FROM local_fallback').get()).toBeFalsy();
  });

  test('a magnet every provider refuses is downloaded locally straight away', async () => {
    refuse = true;
    const t = await seeded('Refused.Film.2024');
    const { results } = await registry.addMagnetWithStrategy(t.magnet, 'Refused.Film.2024');
    refuse = false;
    expect(results.map((r) => [r.provider, r.success])).toEqual([['fakedebrid', false], ['local', true]]);
    await until(async () => (await local(t.hash))?.state === 'seeding');
  });

  test('asked for on debrid only, nothing is downloaded locally: not at once, not when it is stuck, not a private one', async () => {
    const t = await seeded('Debrid.Only.2024');
    const add = (magnet: string | Buffer) => typeof magnet === 'string'
      ? registry.addMagnetWithStrategy(magnet, 'Debrid.Only.2024', 'all', true, true)
      : registry.addTorrentFileWithStrategy(magnet, 'Debrid.Only.2024', 'all', true);
    refuse = true;
    expect((await add(t.magnet)).results.map((r) => [r.provider, r.success])).toEqual([['fakedebrid', false]]);
    refuse = false;
    // Added before with the usual fallback: the later choice counts
    await registry.addMagnetWithStrategy(t.magnet, 'Debrid.Only.2024', 'all', true);
    expect(getDb().prepare('SELECT 1 FROM local_fallback').get()).toBeTruthy();
    await add(t.magnet);
    expect(getDb().prepare('SELECT 1 FROM local_fallback').get()).toBeFalsy();
    await checkStuck((id) => registry.get(id), Date.now() + 7_200_000);
    sent.length = 0;
    const secret = makeTorrent('Private.Only', { 'a.mkv': randomBytes(1000) }, tracker.url, true);
    expect((await add(secret.file)).results).toMatchObject([{ success: false, error: expect.stringContaining('private tracker') }]);
    expect(sent).toEqual([]);
    expect(await local(t.hash)).toBeUndefined();
    expect(await local(secret.hash)).toBeUndefined();
  });

  test('with local torrents off, a private .torrent is refused rather than sent to debrid', async () => {
    sent.length = 0;
    const t = makeTorrent('Other.Private', { 'a.mkv': randomBytes(1000) }, tracker.url, true);
    config.localTorrentsEnabled = false;
    try {
      expect((await upload(t.file)).status).toBe(415);
    } finally { config.localTorrentsEnabled = true; }
    expect(sent).toEqual([]);
  });

  test('the engine comes back by itself if it dies', async () => {
    const count = (await listLocal()).length;
    const { execSync } = await import('child_process');
    execSync(`pkill -KILL -x -P ${process.pid} schrodrive-torr || true`); // names are cut at 15 characters
    seed.start();
    await until(() => localStatus().catch(() => null), 20_000);
    expect((await listLocal()).length).toBe(count);
  });
});
