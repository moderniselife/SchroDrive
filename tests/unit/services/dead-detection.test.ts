import { afterEach, describe, expect, test } from 'bun:test';
import axios from 'axios';
import { WebDAVBridge } from '../../../src/services/webdavBridge';
import { addMagnetOnce, scanBridgeDead, searchQueriesFor } from '../../../src/services/deadScanner';
import { config } from '../../../src/core/config';
import { getActiveBridges } from '../../../src/services/mount';
import { registry } from '../../../src/providers';
import { getAllDeadTorrents, upsertDeadTorrent } from '../../../src/core/db';
import { TransientResolutionError, isTransientResolutionFailure } from '../../../src/core/errors';
import { addToBlacklist, isBlacklisted } from '../../../src/core/blacklist';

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
  test('a dead torrent only goes where it is cached, when asked to', async () => {
    const calls: string[] = [];
    const provider = { listTorrents: async () => [], addMagnet: async () => { calls.push('add'); }, addMagnetIfCached: async () => { calls.push('cached'); } };
    const magnet = `magnet:?xt=urn:btih:${'d'.repeat(40)}`;
    await addMagnetOnce(provider, magnet, 'x', true);
    config.repairCachedOnly = true;
    try {
      await addMagnetOnce(provider, magnet, 'x', true);
      await addMagnetOnce(provider, magnet, 'x');
    } finally { config.repairCachedOnly = false; }
    expect(calls).toEqual(['add', 'cached', 'add']);
  });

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
  const setup = (repair: () => Promise<{ repaired: boolean; reason?: string }>) => {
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
    const t = setup(async () => { tried++; return { repaired: true }; });
    const before = config.bridgeDeadRepair;
    (config as any).bridgeDeadRepair = false;
    try {
      const summary = await scanBridgeDead();
      expect(tried).toBe(0);
      expect(summary.repaired).toBe(0);
    } finally { (config as any).bridgeDeadRepair = before; t.restore(); }
  }, 20000);

  test('on: a torrent the provider repairs is kept and cleared', async () => {
    const t = setup(async () => ({ repaired: true }));
    const before = config.bridgeDeadRepair;
    (config as any).bridgeDeadRepair = true;
    try {
      const summary = await scanBridgeDead();
      expect(summary.repaired).toBe(1);
      expect(t.deleted).toEqual([]);
      expect(t.cleared).toEqual(['t1']);
    } finally { (config as any).bridgeDeadRepair = before; t.restore(); }
  }, 20000);

  test('on: a repair that answers 451 skips cross-provider move and replaces', async () => {
    // A replacement is a different release of the same content: different hash AND
    // different title (different quality), so it isn't caught by the title blacklist.
    const replacementHash = 'a'.repeat(40);
    const origGet = axios.get;
    (axios as any).get = async () => ({
      data: [{ title: 'Show.S01.720p.WEB-GRP', seeders: 5, size: 100, magnetUrl: `magnet:?xt=urn:btih:${replacementHash}` }],
    });
    (config as any).prowlarrUrl = 'http://127.0.0.1:1';
    (config as any).prowlarrApiKey = 'test-key';
    (config as any).indexerProvider = 'prowlarr';

    // The provider's addMagnet records which magnets it received (for the replacement).
    const added: string[] = [];
    const t = setup(async () => ({ repaired: false, reason: 'legally-blocked' }));
    const savedAdd = alldebrid.addMagnet, savedList = alldebrid.listTorrents, savedConfigured = alldebrid.isConfigured;
    (alldebrid as any).addMagnet = async (magnet: string) => { added.push(magnet); return { id: 'x' }; };
    (alldebrid as any).listTorrents = async () => [] as any;
    (alldebrid as any).isConfigured = () => true;
    const beforeProviders = config.providers;
    config.providers = ['alldebrid'];
    const before = config.bridgeDeadRepair;
    (config as any).bridgeDeadRepair = true;
    try {
      const summary = await scanBridgeDead();
      // Not repaired and not moved across providers.
      expect(summary.repaired).toBe(0);
      expect(summary.crossRepaired).toBe(0);
      // The original is deleted and a replacement is added.
      expect(t.deleted).toEqual(['t1']);
      expect(added).toEqual([`magnet:?xt=urn:btih:${replacementHash}`]);
      expect(isBlacklisted('Show.S01.1080p.WEB-GRP')).toBe(true);
    } finally {
      (config as any).bridgeDeadRepair = before; t.restore(); (axios as any).get = origGet;
      alldebrid.addMagnet = savedAdd; alldebrid.listTorrents = savedList; alldebrid.isConfigured = savedConfigured;
      config.providers = beforeProviders;
    }
  }, 20000);
});

describe('add-time 451 (registry)', () => {
  test('blacklists the title and searches for a replacement', async () => {
    const blockedHash = 'b'.repeat(40);
    const replacementHash = 'c'.repeat(40);
    const origGet = axios.get;
    (axios as any).get = async () => ({
      data: [{ title: 'Show.S01.720p.WEB-GRP', seeders: 5, size: 100, magnetUrl: `magnet:?xt=urn:btih:${replacementHash}` }],
    });
    (config as any).prowlarrUrl = 'http://127.0.0.1:1';
    (config as any).prowlarrApiKey = 'test-key';
    (config as any).indexerProvider = 'prowlarr';

    const added: string[] = [];
    const provider = {
      id: 'fakead', displayName: 'FakeAD',
      isConfigured: () => true, isRateLimited: () => false, getWaitTime: () => 0,
      listTorrents: async () => [] as any,
      addMagnet: async (magnet: string) => {
        if (magnet.includes(blockedHash)) throw Object.assign(new Error('451'), { response: { status: 451 } });
        added.push(magnet);
        return { id: 'x' };
      },
    } as any;
    registry.register(provider);

    const beforeProviders = config.providers;
    config.providers = ['fakead'];
    try {
      const result = await registry.addMagnetWithStrategy(`magnet:?xt=urn:btih:${blockedHash}`, 'Show.S01.1080p.WEB-GRP');
      // The blocked add failed on the provider.
      expect(result.results.some(r => r.provider === 'fakead' && r.success === false)).toBe(true);
      // The title is blacklisted.
      expect(isBlacklisted('Show.S01.1080p.WEB-GRP')).toBe(true);
      // A replacement (different hash) was added.
      expect(added).toEqual([`magnet:?xt=urn:btih:${replacementHash}`]);
    } finally {
      config.providers = beforeProviders; (axios as any).get = origGet;
    }
  }, 20000);

  test('does not re-add the same blocked hash as the replacement', async () => {
    const blockedHash = 'd'.repeat(40);
    const origGet = axios.get;
    // Same hash as the blocked torrent but a different title, so only the
    // hash-exclusion (not the title blacklist) can reject this result.
    (axios as any).get = async () => ({
      data: [{ title: 'Show.S01.720p.WEB-GRP', seeders: 5, size: 100, magnetUrl: `magnet:?xt=urn:btih:${blockedHash}` }],
    });
    (config as any).prowlarrUrl = 'http://127.0.0.1:1';
    (config as any).prowlarrApiKey = 'test-key';
    (config as any).indexerProvider = 'prowlarr';

    const added: string[] = [];
    const provider = {
      id: 'fakead2', displayName: 'FakeAD2',
      isConfigured: () => true, isRateLimited: () => false, getWaitTime: () => 0,
      listTorrents: async () => [] as any,
      addMagnet: async (magnet: string) => {
        if (magnet.includes(blockedHash)) throw Object.assign(new Error('451'), { response: { status: 451 } });
        added.push(magnet);
        return { id: 'x' };
      },
    } as any;
    registry.register(provider);

    const beforeProviders = config.providers;
    config.providers = ['fakead2'];
    try {
      await registry.addMagnetWithStrategy(`magnet:?xt=urn:btih:${blockedHash}`, 'Show.S01.1080p.WEB-GRP');
      // The replacement search returned only the blocked hash, so nothing should be added.
      expect(added).toEqual([]);
    } finally {
      config.providers = beforeProviders; (axios as any).get = origGet;
    }
  }, 20000);
});

describe('real provider repairTorrent (451)', () => {
  test('AllDebrid returns legally-blocked when the re-add answers 451', async () => {
    const hash = 'e'.repeat(40);
    const saved = {
      getInfoHash: alldebrid.getInfoHash,
      deleteTorrent: alldebrid.deleteTorrent,
      addMagnet: alldebrid.addMagnet,
    };
    alldebrid.getInfoHash = async () => hash;
    alldebrid.deleteTorrent = async () => {};
    // The real repairTorrent calls the real addMagnet; make it answer 451.
    alldebrid.addMagnet = async () => {
      throw Object.assign(new Error('451'), { response: { status: 451 } });
    };
    try {
      const result = await alldebrid.repairTorrent('t1');
      expect(result).toEqual({ repaired: false, reason: 'legally-blocked' });
    } finally {
      alldebrid.getInfoHash = saved.getInfoHash;
      alldebrid.deleteTorrent = saved.deleteTorrent;
      alldebrid.addMagnet = saved.addMagnet;
    }
  }, 15000);

  test('AllDebrid returns repaired on a successful re-add', async () => {
    const hash = 'f'.repeat(40);
    const saved = {
      getInfoHash: alldebrid.getInfoHash,
      deleteTorrent: alldebrid.deleteTorrent,
      addMagnet: alldebrid.addMagnet,
    };
    alldebrid.getInfoHash = async () => hash;
    alldebrid.deleteTorrent = async () => {};
    alldebrid.addMagnet = async () => ({ id: 'x' });
    try {
      const result = await alldebrid.repairTorrent('t1');
      expect(result).toEqual({ repaired: true });
    } finally {
      alldebrid.getInfoHash = saved.getInfoHash;
      alldebrid.deleteTorrent = saved.deleteTorrent;
      alldebrid.addMagnet = saved.addMagnet;
    }
  }, 15000);
});
