/**
 * E2E tests for our own torrent client: two copies of it move real data through a real tracker.
 * Needs the engine built (cargo build --release in engine/); skipped otherwise, except in CI.
 */

import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { randomBytes } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { ENGINE, Engine, makeTorrent, startTracker, until } from './swarm';

setDefaultTimeout(60_000);

if (!ENGINE && process.env.CI) throw new Error('Build the engine before the tests');

describe.skipIf(!ENGINE)('torrent engine', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'schrodrive-swarm-'));
  const files = { 'Show.S01E01.mkv': randomBytes(700_000), 'Extras/Show.nfo': randomBytes(5_000) };
  const size = 705_000;
  let tracker: Awaited<ReturnType<typeof startTracker>>;
  let t: ReturnType<typeof makeTorrent>;
  let seed: Engine;
  let peer: Engine;
  const from = (e: Engine) => tracker.seen.filter((a) => a.port === e.port);

  beforeAll(async () => {
    tracker = await startTracker();
    t = makeTorrent('Show.S01', files, tracker.url, true);
    seed = new Engine(path.join(root, 'seed'), 18391, 18491);
    peer = new Engine(path.join(root, 'peer'), 18392, 18492);
    // The seed already has the files, as when moving over from another client
    for (const [name, data] of Object.entries(files)) {
      const to = path.join(seed.dir, 'data', t.hash, name);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.writeFileSync(to, data);
    }
    seed.start();
    peer.start();
    await Promise.all([seed.ready(), peer.ready()]);
  });

  afterAll(async () => {
    await Promise.all([seed.stop(), peer.stop()]);
    tracker.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  test('refuses anyone without the token', async () => {
    await expect(seed.call('GET', '/torrents', undefined, 'wrong')).rejects.toThrow('401');
  });

  test('seeds files that are already there without reporting them as downloaded', async () => {
    await seed.call('POST', '/torrents', { torrent: t.file.toString('base64') });
    await until(async () => (await seed.one()).state === 'seeding', 20_000, () => seed.log);
    const first = await until(() => from(seed)[0]);
    expect(first).toMatchObject({ event: 'started', downloaded: 0, left: 0 });
    expect(first.agent).toStartWith('SchroDrive/');
  });

  test('downloads, checks and hard-links the files into the library', async () => {
    await peer.call('POST', '/torrents', { torrent: t.file.toString('base64'), category: 'tv' });
    const done = await until(async () => { const o = await peer.one(); return o.path && o; }, 30_000, () => peer.log);
    expect(done).toMatchObject({ state: 'seeding', private: true, category: 'tv', size, done: size });
    for (const [name, data] of Object.entries(files)) {
      expect(fs.readFileSync(path.join(done.path, name)).equals(data)).toBe(true);
      expect(fs.statSync(path.join(done.path, name)).nlink).toBe(2);
    }
  });

  test('tells the tracker once that it completed, with what it downloaded', async () => {
    await until(() => from(peer).some((a) => a.event === 'completed'));
    expect(from(peer).filter((a) => a.event === 'completed')).toEqual([expect.objectContaining({ downloaded: size, left: 0 })]);
    expect(from(seed).some((a) => a.event === 'completed')).toBe(false);
  });

  test('counts uploads, keeps them over a restart, and says goodbye to the tracker', async () => {
    const before = await until(async () => { const o = await seed.one(); return o.uploaded >= size && o; });
    expect(before.ratio).toBeGreaterThanOrEqual(1);
    await seed.stop();
    const stopped = from(seed).find((a) => a.event === 'stopped');
    expect(stopped?.uploaded).toBe(before.uploaded);
    seed.start();
    await seed.ready();
    const after = await until(async () => { const o = await seed.one(); return o?.state === 'seeding' && o; }, 20_000, () => seed.log);
    expect(after.uploaded).toBe(before.uploaded);
  });

  test('stops at its ratio, and resuming it by hand keeps it going', async () => {
    await seed.call('PUT', `/torrents/${t.hash}/rule`, { ratio: 1, minutes: null });
    await until(async () => (await seed.one()).state === 'done');
    await seed.call('POST', `/torrents/${t.hash}/resume`);
    await until(async () => (await seed.one()).state === 'seeding');
    await new Promise((r) => setTimeout(r, 4_500));
    expect((await seed.one()).state).toBe('seeding');
  });

  test('pauses and resumes', async () => {
    await peer.call('POST', `/torrents/${t.hash}/pause`);
    await until(async () => (await peer.one()).state === 'paused');
    await until(() => from(peer).some((a) => a.event === 'stopped'));
    await peer.call('POST', `/torrents/${t.hash}/resume`);
    await until(async () => (await peer.one()).state === 'seeding');
  });

  test('removing a torrent keeps its finished files unless told otherwise', async () => {
    const { path: lib } = await peer.one();
    await peer.call('DELETE', `/torrents/${t.hash}?files=false`);
    expect(fs.existsSync(path.join(lib, 'Show.S01E01.mkv'))).toBe(true);
    expect(fs.existsSync(path.join(peer.dir, 'data', t.hash))).toBe(false);
    const { path: seedLib } = await seed.one();
    await seed.call('DELETE', `/torrents/${t.hash}?files=true`);
    expect(fs.existsSync(seedLib)).toBe(false);
    expect(fs.existsSync(path.join(seed.dir, 'data', t.hash))).toBe(false);
  });

  test('holds downloads when the disk is nearly full', async () => {
    const full = new Engine(path.join(root, 'full'), 18393, 18493, { TORRENTS_MIN_FREE_GB: '99999999' });
    full.start();
    await full.ready();
    await full.call('POST', '/torrents', { torrent: t.file.toString('base64') });
    await until(async () => (await full.one()).state === 'disk_full');
    await full.stop();
  });

  test('does not run at all while its network interface is missing', async () => {
    const vpn = new Engine(path.join(root, 'vpn'), 18394, 18494, { TORRENTS_INTERFACE: 'novpn0' });
    expect(await vpn.start()).not.toBe(0);
    expect(vpn.log).toContain('novpn0 is not up');
  });
});
