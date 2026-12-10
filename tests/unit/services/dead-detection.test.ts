import { afterEach, describe, expect, test } from 'bun:test';
import { WebDAVBridge } from '../../../src/services/webdavBridge';
import { addMagnetOnce, scanBridgeDead, searchQueriesFor } from '../../../src/services/deadScanner';
import { config } from '../../../src/core/config';
import { getActiveBridges } from '../../../src/services/mount';
import { registry } from '../../../src/providers';
import { getAllDeadTorrents, upsertDeadTorrent } from '../../../src/core/db';
import { TransientResolutionError, isTransientResolutionFailure } from '../../../src/core/errors';

const dir = (id: string) => ({ id, name: id, originalName: id }) as any;
const file = { id: 'f', name: 'f.mkv' } as any;
const rows = (id: string) => getAllDeadTorrents().filter(r => r.torrentKey === id);

const alldebrid = registry.get('alldebrid') as any;
const originalResolve = alldebrid.resolveDownloadUrl;
afterEach(() => { alldebrid.resolveDownloadUrl = originalResolve; });

describe('what counts as a transient failure', () => {
  test('rate limits, outages and network errors are; a missing file is not', () => {
    for (const status of [429, 503, 500, 423, 401]) {
      expect(isTransientResolutionFailure({ response: { status } })).toBe(true);
    }
    expect(isTransientResolutionFailure({ code: 'ECONNRESET' })).toBe(true);
    expect(isTransientResolutionFailure({ response: { status: 404 } })).toBe(false);
  });
});

describe('bridge failure counting', () => {
  test('transient failures never count against a torrent', async () => {
    const bridge = new WebDAVBridge({ provider: 'alldebrid', port: 0 } as any) as any;
    alldebrid.resolveDownloadUrl = async () => { throw new TransientResolutionError('429'); };
    expect(await bridge.resolveDownloadUrl(dir('t-transient'), file)).toBeNull();
    expect(rows('t-transient')).toHaveLength(0);
    expect(bridge.getDeadTorrents().size).toBe(0);
  }, 15000);

  test('a later success clears the stored count', async () => {
    const bridge = new WebDAVBridge({ provider: 'alldebrid', port: 0 } as any) as any;
    alldebrid.resolveDownloadUrl = async () => null;
    await bridge.resolveDownloadUrl(dir('t-recovers'), file);
    expect(rows('t-recovers')[0]?.failureCount).toBe(1);

    alldebrid.resolveDownloadUrl = async () => 'https://cdn.example/f.mkv';
    await bridge.resolveDownloadUrl(dir('t-recovers'), file);
    expect(rows('t-recovers')).toHaveLength(0);
  }, 15000);

  test('counts left over from older versions are discarded on start', () => {
    upsertDeadTorrent('t-legacy', 'alldebrid', 't-legacy', 'x', 9, undefined, 'Download resolution failed after retries');
    new WebDAVBridge({ provider: 'alldebrid', port: 0 } as any);
    expect(rows('t-legacy')).toHaveLength(0);
  });
});

describe('bridge-dead handling', () => {
  test('keeps the torrent when no replacement can be found', async () => {
    const deleted: string[] = [];
    const cleared: string[] = [];
    const originalDelete = alldebrid.deleteTorrent;
    const originalHash = alldebrid.getInfoHash;
    alldebrid.deleteTorrent = async (id: string) => { deleted.push(id); };
    alldebrid.getInfoHash = async () => null;
    getActiveBridges().set('alldebrid', {
      // A bare hash cannot be searched for, so there is never a replacement
      getDeadTorrents: () => new Map([['a'.repeat(40), { name: 'a'.repeat(40), failureCount: 10 }]]),
      clearDeadTorrent: (id: string) => cleared.push(id),
    } as any);
    try {
      const summary = await scanBridgeDead();
      expect(summary.deleted).toBe(0);
      expect(deleted).toEqual([]);
      expect(cleared).toHaveLength(1);
    } finally {
      alldebrid.deleteTorrent = originalDelete;
      alldebrid.getInfoHash = originalHash;
      getActiveBridges().delete('alldebrid');
    }
  });
});

describe('addMagnetOnce', () => {
  test('does not add a second copy of a hash the account already has', async () => {
    const added: string[] = [];
    const provider = {
      listTorrents: async () => [{ raw: { hash: 'B'.repeat(40) } }] as any,
      addMagnet: async (magnet: string) => { added.push(magnet); },
    };
    await addMagnetOnce(provider, `magnet:?xt=urn:btih:${'b'.repeat(40)}`);
    expect(added).toEqual([]);
    await addMagnetOnce(provider, `magnet:?xt=urn:btih:${'c'.repeat(40)}`);
    expect(added).toHaveLength(1);
  });
});

describe('replacement search queries', () => {
  test('season packs are searched the way indexers name them', () => {
    expect(searchQueriesFor('The.Big.Bang.Theory.SEASON.11.S11.COMPLETE.720p.WEB.2CH.x265.HEVC-PSA')).toContain('The Big Bang Theory S11');
    const family = searchQueriesFor('F Is for Family (2015) Season 1-5 S01-S05 + Extras (1080p Mixed x265 HEVC 10bit EAC3 5.1 t3nzin)');
    expect(family).toContain('F Is for Family S01-S05');
    expect(family).toContain('F Is for Family complete series');
    // a plain one is left as it was
    expect(searchQueriesFor('Arrested.Development.S05.1080p.NF.WEB.DD5.1.x264-NTb[rartv]')).toEqual(['Arrested Development S05']);
    expect(searchQueriesFor('a'.repeat(40))).toEqual([]);
  });
});

describe('bridge-dead repair (BRIDGE_DEAD_REPAIR)', () => {
  const hash = 'd'.repeat(40);
  const setup = (repair: () => Promise<boolean>) => {
    const deleted: string[] = [];
    const cleared: string[] = [];
    const saved = { del: alldebrid.deleteTorrent, hash: alldebrid.getInfoHash, repair: alldebrid.repairTorrent };
    alldebrid.deleteTorrent = async (id: string) => { deleted.push(id); };
    alldebrid.getInfoHash = async () => hash;
    alldebrid.repairTorrent = repair;
    getActiveBridges().set('alldebrid', {
      getDeadTorrents: () => new Map([['t1', { name: 'Show.S01.1080p.WEB-GRP', failureCount: 10 }]]),
      clearDeadTorrent: (id: string) => cleared.push(id),
    } as any);
    return {
      deleted, cleared, restore: () => {
        alldebrid.deleteTorrent = saved.del; alldebrid.getInfoHash = saved.hash; alldebrid.repairTorrent = saved.repair;
        getActiveBridges().delete('alldebrid');
      },
    };
  };

  test('off by default: no repair is tried', async () => {
    let tried = 0;
    const t = setup(async () => { tried++; return true; });
    const before = config.bridgeDeadRepair;
    (config as any).bridgeDeadRepair = false;
    try {
      const summary = await scanBridgeDead();
      expect(tried).toBe(0);
      expect(summary.repaired).toBe(0);
    } finally { (config as any).bridgeDeadRepair = before; t.restore(); }
  }, 20000);

  test('on: a torrent the provider repairs is kept and cleared', async () => {
    const t = setup(async () => true);
    const before = config.bridgeDeadRepair;
    (config as any).bridgeDeadRepair = true;
    try {
      const summary = await scanBridgeDead();
      expect(summary.repaired).toBe(1);
      expect(t.deleted).toEqual([]);
      expect(t.cleared).toEqual(['t1']);
    } finally { (config as any).bridgeDeadRepair = before; t.restore(); }
  }, 20000);
});
