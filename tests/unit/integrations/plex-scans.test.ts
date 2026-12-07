import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { config } from '../../../src/core/config';
import { cancelPlexScans, isPlexScanning } from '../../../src/integrations/plex';

const calls: string[] = [];
let server: ReturnType<typeof Bun.serve>;
const saved = { url: config.plexUrl, token: config.plexToken };

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    fetch(req) {
      const u = new URL(req.url);
      calls.push(`${req.method} ${u.pathname}`);
      if (u.pathname === '/library/sections') return Response.json({ MediaContainer: { Directory: [{ key: '1' }, { key: '9' }] } });
      if (u.pathname === '/activities') return Response.json({ MediaContainer: { Activity: [{ type: 'library.update.section' }] } });
      return new Response(null, { status: 200 });
    },
  });
  Object.assign(config, { plexUrl: `http://127.0.0.1:${server.port}`, plexToken: 't' });
});
afterAll(() => { server.stop(true); Object.assign(config, { plexUrl: saved.url, plexToken: saved.token }); });

describe('Plex scans', () => {
  test('every section is asked to stop scanning', async () => {
    expect(await cancelPlexScans()).toBe(2);
    expect(calls).toContain('DELETE /library/sections/1/refresh');
    expect(calls).toContain('DELETE /library/sections/9/refresh');
  });

  test('a running library scan is detected', async () => {
    expect(await isPlexScanning()).toBe(true);
  });

  test('an unreachable Plex never blocks shutdown', async () => {
    Object.assign(config, { plexUrl: 'http://127.0.0.1:1' });
    expect(await cancelPlexScans(500)).toBe(0);
    Object.assign(config, { plexUrl: `http://127.0.0.1:${server.port}` });
  });
});
