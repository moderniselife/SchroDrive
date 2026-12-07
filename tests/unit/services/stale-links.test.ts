import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { WebDAVBridge, probeDownloadUrl } from '../../../src/services/webdavBridge';

let server: ReturnType<typeof Bun.serve>;
let base = '';
beforeAll(() => {
  server = Bun.serve({
    port: 0,
    fetch(req) {
      const p = new URL(req.url).pathname;
      if (p === '/gone') return new Response('expired', { status: 403 });
      if (p === '/slow') return new Promise<Response>((r) => setTimeout(() => r(new Response('x')), 3000));
      return new Response('x', { status: 206 });
    },
  });
  base = `http://127.0.0.1:${server.port}`;
});
afterAll(() => server.stop(true));

describe('cached download links', () => {
  test('a rejected link is dead; a working or slow one is not', async () => {
    expect(await probeDownloadUrl(`${base}/ok`)).toBe('ok');
    expect(await probeDownloadUrl(`${base}/gone`)).toBe('dead');
    expect(await probeDownloadUrl(`${base}/slow`, 200)).toBe('ok');
    expect(await probeDownloadUrl('http://127.0.0.1:1/refused', 500)).toBe('ok');
  });

  test('an old link is checked once, and a dead one is dropped', async () => {
    const b = new WebDAVBridge({ provider: 'realdebrid', port: 0 } as any) as any;
    b.cache.setDownloadUrl('t:1', `${base}/gone`);
    b.cache.urlCheckedAt.set('t:1', 0);
    expect(await b.cachedUrlStillWorks('t:1', `${base}/gone`)).toBe(false);
    expect(b.cache.getDownloadUrl('t:1')).toBeNull();
    expect(b.cache.getStaleDownloadUrl('t:1')).toBeNull();

    b.cache.setDownloadUrl('t:2', `${base}/ok`);
    b.cache.urlCheckedAt.set('t:2', 0);
    expect(await b.cachedUrlStillWorks('t:2', `${base}/ok`)).toBe(true);
    // Recently confirmed: trusted without another request
    expect(await b.cachedUrlStillWorks('t:2', `${base}/gone`)).toBe(true);
  });
});

describe('fresh Real-Debrid links that are still warming up', () => {
  test('are held back while the CDN answers 503', async () => {
    const { waitUntilServing } = await import('../../../src/services/webdavBridge');
    const answers = [503, 503, 206];
    const waits: number[] = [];
    expect(await waitUntilServing('u', 8, 1500, async () => answers.shift()!, async (ms) => { waits.push(ms); })).toBe(true);
    expect(waits).toEqual([1500, 1500]);
    expect(await waitUntilServing('u', 3, 10, async () => 503, async () => {})).toBe(false);
    expect(await waitUntilServing('u', 3, 10, async () => { throw new Error('net'); }, async () => {})).toBe(true);
  });
});
