/** Real seeder counts: the tracker protocol, and what the answers come down to. */

import { afterEach, describe, expect, test } from 'bun:test';
import dgram from 'dgram';
import { fromMagnet, realSeeders, scrape, verdict } from '../../../src/services/seeders';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const open: dgram.Socket[] = [];
afterEach(() => { for (const s of open.splice(0)) s.close(); });

/** A tracker that knows of these seeders. */
async function tracker(seeders: Record<string, number>, o: { fail?: boolean } = {}): Promise<string> {
  const s = dgram.createSocket('udp4');
  open.push(s);
  const cid = Buffer.from('0102030405060708', 'hex');
  s.on('message', (m, from) => {
    if (m.length === 16 && m.readBigUInt64BE(0) === 0x41727101980n) {
      s.send(Buffer.concat([Buffer.alloc(4), m.subarray(12, 16), cid]), from.port, from.address);
      return;
    }
    if (!m.subarray(0, 8).equals(cid) || m.readUInt32BE(8) !== 2) return;
    const out = [Buffer.from([0, 0, 0, o.fail ? 3 : 2]), m.subarray(12, 16)];
    for (let i = 16; i < m.length; i += 20) {
      const n = Buffer.alloc(12);
      n.writeUInt32BE(seeders[m.subarray(i, i + 20).toString('hex')] ?? 0, 0);
      out.push(n);
    }
    s.send(Buffer.concat(out), from.port, from.address);
  });
  await new Promise<void>((r) => s.bind(0, '127.0.0.1', () => r()));
  return `127.0.0.1:${s.address().port}`;
}

describe('scrape', () => {
  test('gets the seeders of each torrent', async () => {
    expect(await scrape(await tracker({ [A]: 335 }), [A, B])).toEqual(new Map([[A, 335], [B, 0]]));
  });
  test('an error or silence is no answer', async () => {
    expect(await scrape(await tracker({}, { fail: true }), [A])).toBeNull();
    const silent = dgram.createSocket('udp4');
    open.push(silent);
    await new Promise<void>((r) => silent.bind(0, '127.0.0.1', () => r()));
    expect(await scrape(`127.0.0.1:${silent.address().port}`, [A], 150)).toBeNull();
  });
});

describe('verdict', () => {
  const none = (...t: string[]) => t.map((tracker) => ({ tracker, seeders: 0 }));
  test('the highest count wins', () => expect(verdict({ hash: A, trackers: [] }, [{ tracker: 'x:1', seeders: 2 }, { tracker: 'y:1', seeders: 9 }])).toBe(9));
  test('nobody, when enough trackers say so', () => expect(verdict({ hash: A, trackers: [] }, none('x:1', 'y:1', 'z:1'))).toBe(0));
  test('two answers are not enough to say nobody', () => expect(verdict({ hash: A, trackers: [] }, none('x:1', 'y:1'))).toBeNull());
  test('one that is announced elsewhere is not known', () => expect(verdict({ hash: A, trackers: ['other:9'] }, none('x:1', 'y:1', 'z:1'))).toBeNull());
  test('one of its own trackers answered', () => expect(verdict({ hash: A, trackers: ['other:9', 'y:1'] }, none('x:1', 'y:1', 'z:1'))).toBe(0));
});

test('a magnet says which torrent and which trackers', () => {
  expect(fromMagnet(`magnet:?xt=urn:btih:${A.toUpperCase()}&tr=udp%3A%2F%2FTracker.Example%3A1337%2Fannounce`)).toEqual({ hash: A, trackers: ['tracker.example:1337'] });
  expect(fromMagnet('magnet:?dn=x')).toBeNull();
});

test('answers in order, asks about each torrent once, and never follows a stranger\'s link', async () => {
  const asked: string[][] = [];
  const ask = async (_t: string, hashes: string[]) => { asked.push(hashes); return new Map(hashes.map((h) => [h, h === A ? 4 : 0])); };
  const links = [`magnet:?xt=urn:btih:${B}`, 'http://192.168.1.1/x.torrent', `magnet:?xt=urn:btih:${A}`, `magnet:?xt=urn:btih:${A}&dn=again`];
  expect(await realSeeders(links, ask, 1e12)).toEqual([0, null, 4, 4]);
  expect(asked[0]).toEqual([B, A]);
  const before = asked.length;
  await realSeeders(links, ask, 1e12 + 60_000);
  expect(asked.length).toBe(before);
});
