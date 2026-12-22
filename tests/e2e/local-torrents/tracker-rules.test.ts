/** E2E tests for keeping up what a private tracker asks for, with two engines and a real tracker. */

import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { randomBytes } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { ENGINE, Engine, makeTorrent, startTracker, until } from './swarm';

setDefaultTimeout(60_000);

describe.skipIf(!ENGINE)('private tracker requirements', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'schrodrive-rules-'));
  const HOST = '127.0.0.1';
  const size = 200_000;
  let tracker: Awaited<ReturnType<typeof startTracker>>;
  let seed: Engine;
  let peer: Engine;
  const get = async (e: Engine, hash: string) => (await e.call('GET', '/torrents')).find((t: any) => t.hash === hash);
  const site = async (e: Engine) => (await e.call('GET', '/trackers')).find((t: any) => t.host === HOST);
  const rules = (e: Engine, r: object) => e.call('PUT', `/trackers/${HOST}`, r);

  /** Seeded by `seed`, downloaded in full by `peer`. */
  async function shared(name: string, extra: object = {}) {
    const data = randomBytes(size);
    const t = makeTorrent(name, { 'a.mkv': data }, `${tracker.url}?passkey=secret`, true);
    fs.mkdirSync(path.join(seed.dir, 'data', t.hash), { recursive: true });
    fs.writeFileSync(path.join(seed.dir, 'data', t.hash, 'a.mkv'), data);
    await seed.call('POST', '/torrents', { torrent: t.file.toString('base64') });
    await until(async () => (await get(seed, t.hash)).state === 'seeding');
    await peer.call('POST', '/torrents', { torrent: t.file.toString('base64'), ...extra });
    await until(async () => (await get(peer, t.hash)).path);
    return t.hash;
  }

  beforeAll(async () => {
    tracker = await startTracker();
    // The server's own private rule would stop at once: a requirement has to win over it
    seed = new Engine(path.join(root, 'seed'), 18381, 18481);
    peer = new Engine(path.join(root, 'peer'), 18382, 18482, { TORRENTS_PRIVATE_RATIO: '0' });
    seed.start();
    peer.start();
    await Promise.all([seed.ready(), peer.ready()]);
  });
  afterAll(async () => {
    await Promise.all([seed.stop(), peer.stop()]);
    tracker.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  test('trackers are known by host, without the passkey', async () => {
    const hash = await shared('First');
    await until(async () => (await get(peer, hash)).state === 'done'); // the server's rule
    expect(await site(peer)).toMatchObject({ host: HOST, downloaded: size, torrents: 1, owing: 0 });
    expect(JSON.stringify(await peer.call('GET', '/trackers'))).not.toContain('secret');
  });

  test('setting a requirement starts a stopped torrent again until it is met', async () => {
    const [{ hash }] = await peer.call('GET', '/torrents');
    await rules(peer, { name: 'Home', minutes: 60 });
    const t = await until(async () => { const x = await get(peer, hash); return x.state === 'seeding' && x; });
    expect(t).toMatchObject({ need: { minutes: 60, both: false }, need_met: false });
    expect(await site(peer)).toMatchObject({ name: 'Home', owing: 1, minutes: 60, ratio: null });
  });

  test('removed too early, it keeps seeding, loses only its library copy, and goes once met', async () => {
    const [t] = await peer.call('GET', '/torrents');
    expect((await peer.call('DELETE', `/torrents/${t.hash}?files=true&keep_owing=true`)).removed).toBe(false);
    expect(fs.existsSync(t.path)).toBe(false);
    await new Promise((r) => setTimeout(r, 3_000));
    expect(await get(peer, t.hash)).toMatchObject({ state: 'seeding', leaving: true });
    await peer.stop(); // and it isn't forgotten over a restart
    peer.start();
    await peer.ready();
    await until(async () => (await get(peer, t.hash))?.leaving);
    await rules(peer, { name: 'Home', ratio: 0.00001, minutes: 60, both: false, site_up: size, site_down: size });
    // Its ratio is still 0, so only the time can meet it: ask for less of it
    expect((await get(peer, t.hash)).need_met).toBe(false);
    await rules(peer, { name: 'Home' });
    await until(async () => !(await get(peer, t.hash)));
    expect(fs.existsSync(path.join(peer.dir, 'data', t.hash))).toBe(false);
    // What it downloaded still counts on the tracker
    expect(await site(peer)).toMatchObject({ torrents: 0, uploaded: size, downloaded: size, overall: 1 });
  });

  test('a low overall ratio starts finished torrents again and keeps them going', async () => {
    const hash = await shared('Second');
    await until(async () => (await get(peer, hash)).state === 'done');
    await rules(peer, { name: 'Home', keep_ratio: 1, site_up: 10 * size, site_down: 20 * size });
    await until(async () => (await get(peer, hash)).state === 'seeding');
    expect(await site(peer)).toMatchObject({ recovering: true, overall: 0.5, ratio: null });
    await new Promise((r) => setTimeout(r, 3_000));
    expect((await get(peer, hash)).state).toBe('seeding');
    await rules(peer, { name: 'Home', keep_ratio: 1, site_up: 30 * size, site_down: 20 * size });
    await until(async () => (await get(peer, hash)).state === 'done');
  });

  test('what a release says it needs is used when the tracker has no rule', async () => {
    const hash = await shared('Third', { need: { ratio: 1, minutes: 120, both: false } });
    const t = await get(peer, hash);
    expect(t).toMatchObject({ need: { ratio: 1, minutes: 120 }, need_met: false, state: 'seeding' });
  });
});
