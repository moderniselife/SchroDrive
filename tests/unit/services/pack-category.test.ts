import { describe, expect, test } from 'bun:test';
import { WebDAVBridge } from '../../../src/services/webdavBridge';


describe('Real-Debrid packs named like movies', () => {
  test('move to shows once their files are known, and stay there', () => {
    const id = `pack-${Date.now()}`;
    const b = new WebDAVBridge({ provider: 'realdebrid', port: 0 } as any) as any;
    let changed = 0;
    b.onListingChanged = () => { changed++; };
    const dir = { id, name: 'BoJack Horseman', files: [] };
    expect(b.categoryOf(dir)).toBe('movies'); // nothing known yet
    b.cache.setTorrentInfo(id, [{ id: '1', name: 'BoJack.Horseman.S01E01.mkv', size: 1 }, { id: '2', name: 'BoJack.Horseman.S01E02.mkv', size: 1 }]);
    expect(b.categoryOf(dir)).toBe('shows');
    expect(changed).toBe(1);
    // a fresh bridge (restart) with no file cache still knows
    const after = new WebDAVBridge({ provider: 'realdebrid', port: 0 } as any) as any;
    expect(after.categoryOf(dir)).toBe('shows');
    expect(b.filterDirectoriesByView([dir], 'movies')).toEqual([]);
  });

  test('a real movie stays a movie', () => {
    const id = `movie-${Date.now()}`;
    const b = new WebDAVBridge({ provider: 'realdebrid', port: 0 } as any) as any;
    b.cache.setTorrentInfo(id, [{ id: '1', name: 'Up.2009.1080p.mkv', size: 1 }, { id: '2', name: 'Up.2009.sample.mkv', size: 1 }]);
    expect(b.categoryOf({ id, name: 'Up 2009 1080p', files: [] })).toBe('movies');
  });
});

describe('learning pack categories in the background', () => {
  test('fetches files for movie-named torrents nobody has opened', async () => {
    const { registry } = await import('../../../src/providers');
    const rd = registry.get('realdebrid') as any;
    const original = rd.fetchTorrentFiles;
    const fetched: string[] = [];
    rd.fetchTorrentFiles = async (id: string) => { fetched.push(id); return [{ id: '1', name: 'Show.S01E01.mkv', size: 1 }, { id: '2', name: 'Show.S01E02.mkv', size: 1 }]; };
    try {
      const b = new WebDAVBridge({ provider: 'realdebrid', port: 0 } as any) as any;
      const pack = { id: `learn-${Date.now()}`, name: 'Some Show', files: [] };
      const show = { id: `learn2-${Date.now()}`, name: 'Other.S02.1080p', files: [] };
      await b.learnPackCategories([pack, show]);
      expect(fetched).toEqual([pack.id]);
      expect(b.categoryOf(pack)).toBe('shows');
    } finally {
      rd.fetchTorrentFiles = original;
    }
  });
});

describe('forgetting a torrent\'s files', () => {
  test('drops the stale fallback copy as well', () => {
    const b = new WebDAVBridge({ provider: 'realdebrid', port: 0 } as any) as any;
    b.cache.setTorrentInfo('arch', [{ id: '1', name: 'e1.mkv', size: 1, linkIndex: 0 }]);
    expect(b.cache.getStaleTorrentInfo('arch')).toHaveLength(1);
    b.cache.forgetTorrentInfo('arch');
    expect(b.cache.getStaleTorrentInfo('arch')).toBeNull();
    expect(b.cache.getTorrentInfo('arch')).toBeNull();
  });
});
