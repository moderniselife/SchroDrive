import { afterAll, beforeEach, expect, test } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { config } from '../../../src/core/config';
import { isSecretKey } from '../../../src/core/secrets';
import { startLocalTorrents, stopLocalTorrents, tunnelStatus } from '../../../src/services/localTorrents';
import { forgetTunnel, saveTunnel, tunnelInput, tunnelSettings } from '../../../src/services/torrentTunnel';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'schrodrive-tunnel-'));
const saved = { ...config };
const state = path.join(root, 'state');
const started = path.join(root, 'started');

/** Stands in for the engine: says yes to settings with "good" in them, and notes when it is started. */
function engine(knowsTunnels: boolean) {
  const bin = path.join(root, `engine-${knowsTunnels}`);
  fs.writeFileSync(bin, `#!/bin/sh
if [ "$1" = check-tunnel ] && ${knowsTunnels}; then
  if grep -q good; then echo wireguard; exit 0; fi
  echo "Error: the file has no DNS line" >&2; exit 1
fi
[ -n "$TORRENTS_DIR" ] || { echo "Error: TORRENTS_DIR is not set" >&2; exit 1; }
echo "tunnel=$TORRENTS_TUNNEL $(cat)" > ${started}
exec sleep 30
`, { mode: 0o755 });
  return bin;
}

beforeEach(async () => {
  await stopLocalTorrents(100);
  fs.rmSync(state, { recursive: true, force: true });
  fs.rmSync(started, { force: true });
  Object.assign(config, {
    localTorrentsEnabled: true, localTorrentsStateDir: state, localTorrentsDir: root, localTorrentsBin: engine(true), localTorrentsApiPort: 1,
    localTorrentsVpnConfig: '', localTorrentsVpnUsername: '', localTorrentsVpnPassword: '', localTorrentsVpnDns: [], localTorrentsProxy: '',
  });
});
afterAll(async () => {
  await stopLocalTorrents(100);
  Object.assign(config, saved);
  fs.rmSync(root, { recursive: true, force: true });
});
const settle = () => new Promise((r) => setTimeout(r, 400));

test('without a VPN set, the engine starts as it always has', async () => {
  expect(tunnelInput()).toBeNull();
  startLocalTorrents();
  await settle();
  expect(fs.readFileSync(started, 'utf8').trim()).toBe('tunnel=false');
  expect((await tunnelStatus()).state).toBe('off');
});

test('a saved VPN is private, wins over the environment, and reaches the engine', async () => {
  config.localTorrentsProxy = 'socks5://good:1';
  expect(tunnelSettings()?.from).toBe('environment');
  expect(saveTunnel({ config: 'good', password: 'pw' })).toBe('wireguard');
  expect(fs.statSync(path.join(state, 'tunnel.json')).mode & 0o777).toBe(0o600);
  expect(tunnelSettings()).toMatchObject({ from: 'saved', settings: { config: 'good', proxy: '' } });
  startLocalTorrents();
  await settle();
  expect(fs.readFileSync(started, 'utf8')).toMatch(/^tunnel=true .*"password":"pw"/);
  forgetTunnel();
  expect(tunnelSettings()?.from).toBe('environment');
});

test('a file that can\'t be used is not saved over one that works', () => {
  saveTunnel({ config: 'good' });
  expect(() => saveTunnel({ config: 'bad' })).toThrow('The file has no DNS line');
  expect(tunnelSettings()?.settings.config).toBe('good');
});

test.each([
  ['the saved settings are damaged', () => { fs.mkdirSync(state, { recursive: true }); fs.writeFileSync(path.join(state, 'tunnel.json'), '{"conf'); }, 'damaged'],
  ['the VPN file is missing', () => { config.localTorrentsVpnConfig = path.join(root, 'gone.conf'); }, 'can\'t be read'],
  ['the VPN file is empty', () => { config.localTorrentsVpnConfig = path.join(root, 'empty.conf'); fs.writeFileSync(config.localTorrentsVpnConfig, '\n'); }, 'is empty'],
  ['the settings are wrong', () => { config.localTorrentsProxy = 'socks5://bad:1'; }, 'no DNS line'],
  ['the engine is too old to know about VPNs', () => { config.localTorrentsProxy = 'socks5://good:1'; config.localTorrentsBin = engine(false); }, 'TORRENTS_DIR'],
])('torrents never start without the VPN when %s', async (_, given, why) => {
  given();
  startLocalTorrents();
  await settle();
  expect(fs.existsSync(started)).toBe(false);
  const s = await tunnelStatus();
  expect(s.state).toBe('failing');
  expect(s.error).toContain(why);
});

test('proxy and VPN logins are masked with the other secrets', () => {
  expect(['LOCAL_TORRENTS_PROXY', 'LOCAL_TORRENTS_VPN_PASSWORD'].every(isSecretKey)).toBe(true);
});
