import { describe, it, expect } from 'bun:test';
import { findUnavailableFolders, healUnavailable, HEAL_MAX_FOLDERS } from '../../../src/services/plexHeal';

function fakePlex(sections: any[], items: Record<string, any[]>) {
  const calls: string[] = [];
  const get = async (url: string) => {
    calls.push(url);
    if (url === '/library/sections') return { MediaContainer: { Directory: sections } };
    const m = url.match(/sections\/(\d+)\/all\?type=\d+&X-Plex-Container-Start=(\d+)&X-Plex-Container-Size=(\d+)/);
    if (!m) throw new Error('unexpected ' + url);
    const all = items[m[1]] || [];
    const start = Number(m[2]), size = Number(m[3]);
    return { MediaContainer: { totalSize: all.length, Metadata: all.slice(start, start + size) } };
  };
  return { get, calls };
}
const ep = (file: string, deletedAt?: number) => ({ Media: [{ ...(deletedAt ? { deletedAt } : {}), Part: [{ file }] }] });

describe('targeted Plex heal', () => {
  it('finds the folders of unavailable files, skipping music libraries', async () => {
    const { get, calls } = fakePlex(
      [{ key: '1', type: 'movie' }, { key: '9', type: 'show' }, { key: '13', type: 'artist' }],
      { '1': [ep('/m/A (2000)/a.mkv'), ep('/m/B (2001)/b.mkv', 5)], '9': [ep('/a/X/S1/e1.mkv', 5), ep('/a/X/S1/e2.mkv', 5), ep('/a/Y/e.mkv')] },
    );
    const r = await findUnavailableFolders(get);
    expect(r.items).toBe(3);
    expect([...r.sections.get('1')!]).toEqual(['/m/B (2001)']);
    expect([...r.sections.get('9')!]).toEqual(['/a/X/S1']);
    expect(calls.some((c) => c.includes('sections/13/all'))).toBe(false);
  });

  it('pages through large libraries', async () => {
    const many = Array.from({ length: 2500 }, (_, i) => ep(`/s/show${i}/e.mkv`, i === 2400 ? 1 : undefined));
    const { get, calls } = fakePlex([{ key: '11', type: 'show' }], { '11': many });
    const r = await findUnavailableFolders(get);
    expect(r.items).toBe(1);
    expect(calls.filter((c) => c.includes('/all?')).length).toBe(3);
  });

  it('rescans only the affected folders, and nothing when all is available', async () => {
    const scanned: string[] = []; const full: (string | undefined)[] = [];
    const { get } = fakePlex([{ key: '1', type: 'movie' }], { '1': [ep('/m/A/a.mkv', 1), ep('/m/B/b.mkv')] });
    const r = await healUnavailable(get, async (k, f) => { scanned.push(`${k}:${f}`); }, async (k) => { full.push(k); });
    expect(scanned).toEqual(['1:/m/A']);
    expect(full).toEqual([]);
    expect(r.full).toBe(false);

    scanned.length = 0;
    const clean = fakePlex([{ key: '1', type: 'movie' }], { '1': [ep('/m/B/b.mkv')] });
    await healUnavailable(clean.get, async (k, f) => { scanned.push(f); }, async (k) => { full.push(k); });
    expect(scanned).toEqual([]);
    expect(full).toEqual([]);
  });

  it('falls back to a whole-library scan when too many folders or Plex cannot list', async () => {
    const lots = Array.from({ length: HEAL_MAX_FOLDERS + 1 }, (_, i) => ep(`/m/${i}/x.mkv`, 1));
    const full: (string | undefined)[] = []; let folders = 0;
    const { get } = fakePlex([{ key: '1', type: 'movie' }], { '1': lots });
    await healUnavailable(get, async () => { folders++; }, async (k) => { full.push(k); });
    expect(folders).toBe(0);
    expect(full).toEqual(['1']);

    full.length = 0;
    const r = await healUnavailable(async () => { throw new Error('down'); }, async () => {}, async (k) => { full.push(k); });
    expect(full).toEqual([undefined]);
    expect(r.full).toBe(true);
  });
});
