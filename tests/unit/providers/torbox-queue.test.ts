/** TorBox's own queue: listing it, and starting one when every slot is taken. */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import express from 'express';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import { config } from '../../../src/core/config';
import { idleSlot, TorBoxProvider } from '../../../src/providers/torbox';

const HOUR = 3_600_000;
const at = (hours: number) => new Date(Date.now() - hours * HOUR).toISOString();
const running = (id: number, o: object = {}) => ({ id, hash: `${id}`.repeat(40).slice(0, 40), name: `t${id}`, active: true, seeds: 0, progress: 0, download_speed: 0, download_finished: false, created_at: at(1), ...o });

test('only a torrent that nobody seeds and that got nothing gives up its slot, the oldest first', () => {
  expect(idleSlot([running(1), running(2, { created_at: at(5) }), running(3, { created_at: at(9), seeds: 2 }), running(4, { created_at: at(9), progress: 0.4 })])?.id).toBe(2);
  expect(idleSlot([running(1, { created_at: at(0.05) }), running(2, { active: false }), running(3, { download_speed: 5 })])).toBeUndefined();
});

describe('starting a queued torrent', () => {
  const { torboxApiKey, torboxBaseUrl } = config;
  const calls: string[] = [];
  let list: any[] = [];
  let full = true;
  let server: Server;
  const tb = new TorBoxProvider();

  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use(express.urlencoded({ extended: true }));
    app.get('/v1/api/queued/getqueued', (_q, r) => { r.json({ success: true, data: [{ id: 77, name: 'Wanted', hash: 'a'.repeat(40), created_at: at(3), type: 'torrent' }] }); });
    app.get('/v1/api/torrents/mylist', (_q, r) => { r.json({ success: true, data: list }); });
    app.post('/v1/api/queued/controlqueued', (q, r) => {
      calls.push(`${q.body.operation} ${q.body.queued_id}`);
      if (full) r.status(400).json({ success: false, error: 'ACTIVE_LIMIT', detail: 'You have reached your active download limit.' });
      else r.json({ success: true });
    });
    app.post('/v1/api/torrents/controltorrent', (q, r) => { calls.push(`${q.body.operation} t${q.body.torrent_id}`); full = false; r.json({ success: true }); });
    app.post('/v1/api/torrents/createtorrent', express.raw({ type: '*/*' }), (q, r) => {
      if (String(q.body).includes('In.The.Queue')) { r.status(400).json({ success: false, error: 'DIFF_ISSUE', detail: 'Download already queued.' }); return; }
      if (String(q.body).includes('Refused')) { r.status(400).json({ success: false, error: 'BOZO_TORRENT', detail: 'Invalid torrent.' }); return; }
      if (String(q.body).includes('add_only_if_cached')) { r.status(404).json({ success: false, error: 'DOWNLOAD_NOT_CACHED', detail: 'Not cached.' }); return; } calls.push('add'); r.json({ success: true, data: { torrent_id: 9 } }); });
    server = await new Promise((done) => { const s = app.listen(0, '127.0.0.1', () => done(s)); });
    Object.assign(config, { torboxApiKey: 'k', torboxBaseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
  });
  afterAll(() => { Object.assign(config, { torboxApiKey, torboxBaseUrl }); server.close(); });
  beforeEach(() => { calls.length = 0; full = true; });

  test('the queue is listed', async () => {
    expect(await tb.listQueued()).toMatchObject([{ id: '77', name: 'Wanted', status: 'queued' }]);
  });

  test('with a free slot it just starts', async () => {
    full = false;
    await tb.startQueued('77');
    expect(calls).toEqual(['start 77']);
  });

  test('with every slot taken, a dead one goes to the back of the queue', async () => {
    list = [running(1), running(2, { seeds: 4 })];
    await tb.startQueued('77');
    expect(calls).toEqual(['start 77', 'delete t1', 'start 77', 'add']);
  });

  test('one it does not have cached is refused, and that is no outage', async () => {
    await expect(tb.addMagnetIfCached('magnet:?xt=urn:btih:x', 'x')).rejects.toThrow('does not have it cached');
    expect(tb.isRateLimited()).toBe(false);
  });

  test('one that is in the queue already counts as added, a refused one does not', async () => {
    const magnet = `magnet:?xt=urn:btih:${'b'.repeat(40)}`;
    expect(await tb.addMagnet(magnet, 'In.The.Queue')).toEqual({ id: '' });
    expect(await tb.addTorrentFile(Buffer.from('d4:infod4:name1:xee'), 'In.The.Queue')).toEqual({ id: '' });
    await expect(tb.addMagnet(magnet, 'Refused')).rejects.toThrow();
  });

  test('nothing that is moving is ever stopped', async () => {
    list = [running(2, { seeds: 4 })];
    await expect(tb.startQueued('77')).rejects.toThrow('Every TorBox slot is busy');
    expect(calls).toEqual(['start 77']);
  });
});
