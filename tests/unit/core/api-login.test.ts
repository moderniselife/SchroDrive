/** The API's login. */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import express from 'express';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import { apiLogin, hasKey } from '../../../src/core/apiLogin';

const KEY = 'correct horse';
const basic = (user: string, pass: string) => `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;

test('the key counts in each of its places, and nothing else does', () => {
  expect(hasKey({ 'x-api-key': KEY }, KEY)).toBe(true);
  expect(hasKey({ authorization: `Bearer ${KEY}` }, KEY)).toBe(true);
  expect(hasKey({ authorization: basic('anyone', KEY) }, KEY)).toBe(true);
  for (const h of [{}, { 'x-api-key': '' }, { 'x-api-key': 'correct' }, { authorization: KEY }, { authorization: basic(KEY, 'x') }, { authorization: 'Basic' }]) expect(hasKey(h, KEY)).toBe(false);
});

describe('over HTTP', () => {
  const servers: Server[] = [];
  let closed = '';
  let open = '';
  const start = async (key: string, webhookHasLogin = false) => {
    const app = express();
    app.use(apiLogin(key, webhookHasLogin));
    app.use((_q, r) => { r.json({ ok: true }); });
    const s = await new Promise<Server>((done) => { const x = app.listen(0, '127.0.0.1', () => done(x)); });
    servers.push(s);
    return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
  };
  beforeAll(async () => { closed = await start(KEY); open = await start(''); });
  afterAll(() => { for (const s of servers) s.close(); });
  const status = async (url: string, headers = {}) => (await fetch(url, { headers })).status;

  test('without a key nothing changes', async () => {
    expect(await status(`${open}/api/config`)).toBe(200);
  });
  test('with one, everything under /api needs it, however the path is written', async () => {
    for (const p of ['/api/config', '/API/Config', '/api/config/', '/api', '/webhook/overseerr', '/Webhook/overseerr']) expect(await status(closed + p)).toBe(401);
    expect(await status(`${closed}/api/config`, { 'X-Api-Key': KEY })).toBe(200);
  });
  test('health, Watchtower and what has a login of its own stay reachable', async () => {
    for (const p of ['/health', '/api/update-safe', '/torznab/api']) expect(await status(closed + p)).toBe(200);
    expect(await status(`${await start(KEY, true)}/webhook/overseerr`)).toBe(200);
  });
});
