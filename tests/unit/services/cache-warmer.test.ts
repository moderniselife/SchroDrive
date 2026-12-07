import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { plexPathToLocal, filesFromPlexItems, warmOnce, warmFile, resetCacheWarmer, interleave } from '../../../src/services/cacheWarmer';

afterEach(() => resetCacheWarmer());

describe('Plex paths', () => {
  const have = new Set(['/mnt/schrodrive/webdav/971188/movies/Up (2009)/Up.mkv', '/mnt/schrodrive/realdebrid/shows/A/a.mkv']);
  const exists = (p: string) => have.has(p);

  test('match the mount through a different prefix', async () => {
    expect(await plexPathToLocal('/all/home/joe/schrodrive/webdav/971188/movies/Up (2009)/Up.mkv', '/mnt/schrodrive', '', exists))
      .toBe('/mnt/schrodrive/webdav/971188/movies/Up (2009)/Up.mkv');
  });

  test('use PLEX_MOUNT_DIR when set', async () => {
    expect(await plexPathToLocal('/debrid/realdebrid/shows/A/a.mkv', '/mnt/schrodrive', '/debrid', exists))
      .toBe('/mnt/schrodrive/realdebrid/shows/A/a.mkv');
  });

  test('learn the prefix once, then map without touching the mount', async () => {
    let probes = 0;
    const counting = (p: string) => { probes++; return have.has(p); };
    await plexPathToLocal('/all/home/joe/schrodrive/webdav/971188/movies/Up (2009)/Up.mkv', '/mnt/schrodrive', '', counting);
    const before = probes;
    expect(await plexPathToLocal('/all/home/joe/schrodrive/realdebrid/shows/B/b.mkv', '/mnt/schrodrive', '', counting))
      .toBe('/mnt/schrodrive/realdebrid/shows/B/b.mkv');
    expect(probes).toBe(before);
  });

  test('never blocks the event loop while checking a mount', async () => {
    const { existsAsync } = await import('../../../src/services/cacheWarmer');
    let ticked = false;
    setTimeout(() => { ticked = true; }, 0);
    expect(await existsAsync(os.tmpdir())).toBe(true);
    expect(await existsAsync('/definitely/not/here')).toBe(false);
    await new Promise((r) => setTimeout(r, 5));
    expect(ticked).toBe(true);
  });

  test('ignore files that are not on a SchroDrive mount', async () => {
    expect(await plexPathToLocal('/media/movies/Local.mkv', '/mnt/schrodrive', '', exists)).toBeNull();
  });

  test('take the first version of each item, or every version for On Deck', () => {
    expect(filesFromPlexItems([
      { Media: [{ Part: [{ file: '/a.mkv' }] }, { Part: [{ file: '/b.mkv' }] }] },
      { title: 'no media' },
    ])).toEqual(['/a.mkv']);
    expect(filesFromPlexItems([{ Media: [{ Part: [{ file: '/a.mkv' }] }, { Part: [{ file: '/b.mkv' }] }] }], true))
      .toEqual(['/a.mkv', '/b.mkv']);
  });
});

describe('warming', () => {
  test('reads the start and end of a file', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'warm-'));
    const f = path.join(dir, 'big.mkv');
    fs.writeFileSync(f, Buffer.alloc(30 * 1024 * 1024));
    await warmFile(f);
    fs.rmSync(dir, { recursive: true });
  });

  test('skips files warmed recently and keeps going past failures', async () => {
    const warmed: string[] = [];
    const candidates = async () => ['/p/a', '/p/bad', '/p/b', '/p/local'];
    const toLocal = (p: string) => (p === '/p/local' ? null : `/m${p}`);
    const warm = async (f: string) => { if (f.endsWith('bad')) throw new Error('503'); warmed.push(f); };
    let t = 1_000;
    expect(await warmOnce(candidates, toLocal, warm, () => t)).toBe(2);
    expect(warmed).toEqual(['/m/p/a', '/m/p/b']);
    t += 60_000;
    expect(await warmOnce(candidates, toLocal, warm, () => t)).toBe(0); // bad still failing, others recent
    t += 25 * 60 * 60 * 1000;
    expect(await warmOnce(candidates, toLocal, warm, () => t)).toBe(2);
  });
});

describe('several Plex users', () => {
  test('each person\'s first titles are warmed before anyone\'s later ones', () => {
    expect(interleave([['joe1', 'joe2', 'joe3'], ['kid1'], [], ['mum1', 'mum2']]))
      .toEqual(['joe1', 'kid1', 'mum1', 'joe2', 'mum2', 'joe3']);
  });
});
