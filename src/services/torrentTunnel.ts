/**
 * SchroDrive — VPN and proxy settings for local torrents
 *
 * Keeps the VPN file or proxy that torrents must go through. The torrent engine does the rest: it
 * runs in a network of its own where the VPN is the only way out (engine/src/tunnel).
 *
 * If settings exist but can't be read, that is an error and torrents don't start. They never
 * start without a VPN that was asked for.
 *
 * @module services/torrentTunnel
 */

import { spawnSync } from 'child_process';
import dns from 'dns/promises';
import fs from 'fs';
import path from 'path';
import axios from 'axios';
import { config } from '../core/config';

export interface TunnelSettings {
  /** The contents of a WireGuard `.conf` or OpenVPN `.ovpn` file. */
  config?: string;
  username?: string;
  password?: string;
  dns?: string[];
  proxy?: string;
}

export type TunnelKind = 'wireguard' | 'openvpn' | 'proxy';

export class TunnelError extends Error {}

export const localStateDir = (): string => config.localTorrentsStateDir || path.join(path.dirname(config.dbPath), 'torrents');
const file = () => path.join(localStateDir(), 'tunnel.json');

/** What is set, and whether by a person here or by the environment. Throws when it can't be read. */
export function tunnelSettings(): { from: 'saved' | 'environment'; settings: TunnelSettings } | null {
  let saved: string | undefined;
  try { saved = fs.readFileSync(file(), 'utf8'); } catch (err: any) {
    if (err?.code !== 'ENOENT') throw new TunnelError(`The saved VPN settings can't be read (${err?.code}), so torrents don't start`);
  }
  if (saved !== undefined) {
    try { return { from: 'saved', settings: JSON.parse(saved) as TunnelSettings }; }
    catch { throw new TunnelError('The saved VPN settings are damaged, so torrents don\'t start. Set the VPN again'); }
  }
  if (!config.localTorrentsVpnConfig && !config.localTorrentsProxy) return null;
  let text = '';
  if (config.localTorrentsVpnConfig) {
    try { text = fs.readFileSync(config.localTorrentsVpnConfig, 'utf8'); }
    catch (err: any) { throw new TunnelError(`The VPN file ${config.localTorrentsVpnConfig} can't be read (${err?.code}), so torrents don't start`); }
    if (!text.trim()) throw new TunnelError(`The VPN file ${config.localTorrentsVpnConfig} is empty, so torrents don't start`);
  }
  return {
    from: 'environment',
    settings: { config: text, username: config.localTorrentsVpnUsername, password: config.localTorrentsVpnPassword, dns: config.localTorrentsVpnDns, proxy: config.localTorrentsProxy },
  };
}

/** Asks the engine whether it can use these settings. An engine too old to know about VPNs fails this. */
export function checkSettings(settings: TunnelSettings): TunnelKind {
  const r = spawnSync(config.localTorrentsBin, ['check-tunnel'], { input: JSON.stringify(settings), encoding: 'utf8', timeout: 10_000, env: { PATH: process.env.PATH } });
  const kind = r.stdout?.trim();
  if (r.status === 0 && (kind === 'wireguard' || kind === 'openvpn' || kind === 'proxy')) return kind;
  const why = r.error?.message ?? r.stderr?.trim().split('\n')[0].replace(/^Error: /, '');
  throw new TunnelError(why ? why[0].toUpperCase() + why.slice(1) : 'The torrent engine can\'t use this');
}

/** What the engine reads when it starts, or null to run without a VPN because none is set. */
export function tunnelInput(): string | null {
  const t = tunnelSettings();
  if (!t) return null;
  checkSettings(t.settings);
  return JSON.stringify(t.settings);
}

export function saveTunnel(given: TunnelSettings): TunnelKind {
  const text = (v: unknown, max: number) => (typeof v === 'string' ? v.slice(0, max) : '');
  const settings: TunnelSettings = {
    config: text(given.config, 200_000), username: text(given.username, 500), password: text(given.password, 500), proxy: text(given.proxy, 1000).trim(),
    dns: (Array.isArray(given.dns) ? given.dns : []).map((d) => String(d).trim()).filter(Boolean).slice(0, 3),
  };
  const kind = checkSettings(settings);
  fs.mkdirSync(localStateDir(), { recursive: true });
  const temp = `${file()}.new`;
  fs.rmSync(temp, { force: true });
  fs.writeFileSync(temp, JSON.stringify(settings), { mode: 0o600 });
  fs.renameSync(temp, file());
  return kind;
}

/** Forgets the saved one. One from the environment then counts again. */
export function forgetTunnel(): void {
  fs.rmSync(file(), { force: true });
}

/** The address the world sees without the VPN, and which DNS server the machine uses. */
export async function homeAddress(): Promise<{ address: string | null; dns_seen_as: string[] }> {
  const ask = async (url: string) => String((await axios.get(url, { timeout: 10_000, responseType: 'text', proxy: false })).data).trim();
  let address: string | null = null;
  for (const url of ['https://api.ipify.org', 'https://am.i.mullvad.net/ip', 'https://icanhazip.com']) {
    address = await ask(url).catch(() => null);
    if (address) break;
  }
  const seen = await dns.lookup('whoami.akamai.net', { all: true, family: 4 }).catch(() => []);
  return { address, dns_seen_as: seen.map((s) => s.address) };
}
