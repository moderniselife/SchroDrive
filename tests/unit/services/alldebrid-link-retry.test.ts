import { describe, expect, test } from 'bun:test';
import { registry } from '../../../src/providers';
import { WebDAVBridge } from '../../../src/services/webdavBridge';

describe('AllDebrid link resolution', () => {
  test('does not retry a failed unlock for one client read', async () => {
    let calls = 0;
    // The registry is shared by every test file in this run: put the real provider back afterwards.
    const real = registry.get('alldebrid');
    registry.register({
      id: 'alldebrid',
      displayName: 'Fixture AllDebrid',
      isConfigured: () => true,
      isRateLimited: () => false,
      getWaitTime: () => 0,
      fetchDirectories: async () => [{
        id: 'fixture-ad',
        name: 'Fixture.release.mkv',
        originalName: 'Fixture.release.mkv',
        files: [{ id: 'file-1', name: 'file.mkv', size: 10 }],
      }],
      addMagnet: async () => ({ id: 'fixture-ad' }),
      checkExisting: async () => false,
      isTorrentDead: () => false,
      deleteTorrent: async () => {},
      resolveDownloadUrl: async () => {
        calls++;
        return null;
      },
    } as any);

    const bridge = new WebDAVBridge({ provider: 'alldebrid', port: 0 });
    await bridge.start();
    try {
      const address = (bridge as any).server.address();
      const response = await fetch(
        `http://127.0.0.1:${address.port}/__all__/Fixture.release.mkv/file.mkv`,
      );
      expect(response.status).toBe(200);
      expect(calls).toBe(1);
      await response.body?.cancel();
    } finally {
      await bridge.stop();
      if (real) registry.register(real);
    }
  });
});
