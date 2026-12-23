/**
 * SchroDrive — Local torrents
 *
 * Runs SchroDrive's own torrent client (engine/, a small Rust program) and talks to it. It
 * downloads what debrid can't get, and seeds private torrents, which are never sent to debrid.
 * Off unless LOCAL_TORRENTS_ENABLED=true.
 *
 * @module services/localTorrents
 */

import { spawn, type ChildProcess } from 'child_process';
import { randomBytes } from 'crypto';
import path from 'path';
import { config } from '../core/config';
import { localStateDir, tunnelInput, tunnelSettings } from './torrentTunnel';

const LOG = '[local-torrents]';
const RESTART_MIN_MS = 5_000;
const RESTART_MAX_MS = 60_000;

export type LocalState = 'finding' | 'checking' | 'downloading' | 'seeding' | 'paused' | 'done' | 'disk_full' | 'error';

/** A seeding limit; null means that limit never stops it. */
export interface SeedRule { ratio: number | null; minutes: number | null }

/** What a private tracker asks for each torrent. Either is enough, unless `both`. */
export interface Need { ratio?: number | null; minutes?: number | null; both?: boolean }

export interface TrackerRules extends Need {
  name?: string;
  /** Keep everything from it seeding while the overall ratio is below this. */
  keep_ratio?: number | null;
  /** Totals its site shows now, in bytes. */
  site_up?: number;
  site_down?: number;
}

export interface LocalTracker extends Need {
  host: string;
  name: string;
  keep_ratio: number | null;
  uploaded: number;
  downloaded: number;
  /** Overall ratio there; `ratio` is what each torrent needs. */
  overall: number | null;
  torrents: number;
  /** Finished torrents that haven't met the requirement yet. */
  owing: number;
  recovering: boolean;
}

export interface LocalTorrent {
  /** Lowercase info hash. */
  hash: string;
  name: string;
  state: LocalState;
  error: string | null;
  category: string;
  private: boolean;
  size: number;
  done: number;
  finished: boolean;
  uploaded: number;
  ratio: number;
  seeded_secs: number;
  rule: SeedRule;
  down_bps: number;
  up_bps: number;
  peers: number;
  added_at: number;
  completed_at: number | null;
  /** Private torrents: the tracker's host, what it asks for, and whether that is done. */
  tracker: string | null;
  need: Need | null;
  need_met: boolean;
  downloaded: number;
  /** Removed, but still seeding what its tracker asks for. */
  leaving: boolean;
  /** Came from another client; its files are still where that client put them. */
  imported: boolean;
  path: string | null;
  files: Array<{ path: string; size: number; done: number }>;
}

let child: ChildProcess | null = null;
let restartTimer: ReturnType<typeof setTimeout> | null = null;
let stopping = false;
let token = '';
let lastExit = '';

/** Where local torrents live. `library/` in it holds the finished files. */
export function localTorrentsDir(): string {
  return config.localTorrentsDir || path.join(config.mountBase, 'local');
}

export function localLibraryDir(): string {
  return path.join(localTorrentsDir(), 'library');
}

export function localTorrentsOn(): boolean {
  return config.localTorrentsEnabled;
}

/** The engine's settings, as it reads them. Nothing else from our environment is passed on. */
function engineEnv(tunnel: boolean): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    TZ: process.env.TZ,
    SSL_CERT_FILE: process.env.SSL_CERT_FILE,
    SSL_CERT_DIR: process.env.SSL_CERT_DIR,
    TORRENTS_LOG: process.env.LOCAL_TORRENTS_LOG,
    TORRENTS_DIR: localTorrentsDir(),
    TORRENTS_STATE_DIR: localStateDir(),
    TORRENTS_API_PORT: String(config.localTorrentsApiPort),
    TORRENTS_API_TOKEN: token,
    TORRENTS_PEER_PORT: String(config.localTorrentsPort),
    TORRENTS_INTERFACE: config.localTorrentsInterface,
    TORRENTS_TUNNEL: String(tunnel),
    TORRENTS_RATIO: String(config.localTorrentsRatio),
    TORRENTS_SEED_MINUTES: String(config.localTorrentsSeedMinutes),
    TORRENTS_PRIVATE_RATIO: String(config.localTorrentsPrivateRatio),
    TORRENTS_PRIVATE_SEED_MINUTES: String(config.localTorrentsPrivateSeedMinutes),
    TORRENTS_MIN_FREE_GB: String(config.localTorrentsMinFreeGb),
    TORRENTS_DOWN_KBPS: String(config.localTorrentsDownKbps),
    TORRENTS_UP_KBPS: String(config.localTorrentsUpKbps),
    TORRENTS_DHT: String(config.localTorrentsDht),
    TORRENTS_UPNP: String(config.localTorrentsUpnp),
  };
}

/** Starts the engine and keeps it running. */
export function startLocalTorrents(): void {
  if (!localTorrentsOn() || child || restartTimer) return;
  stopping = false;
  token = randomBytes(24).toString('hex');
  launch(RESTART_MIN_MS);
}

function launch(delay: number): void {
  const started = Date.now();
  let tunnel: string | null;
  try {
    tunnel = tunnelInput();
  } catch (err: any) {
    // Never without the VPN that was asked for
    lastExit = err.message;
    console.warn(`${LOG} ${lastExit}; trying again in ${delay / 1000}s`);
    restartTimer = setTimeout(() => { restartTimer = null; launch(Math.min(delay * 2, RESTART_MAX_MS)); }, delay);
    return;
  }
  const proc = spawn(config.localTorrentsBin, [], { env: engineEnv(tunnel !== null), stdio: ['pipe', 'pipe', 'pipe'] });
  // Keys go in here, where no list of processes shows them. It can end before it has read them
  proc.stdin.on('error', () => undefined);
  proc.stdin.end(tunnel ?? '');
  child = proc;
  let last = '';
  const log = (data: Buffer) => {
    for (const line of data.toString().split('\n')) {
      if (!line.trim()) continue;
      last = line.trim().replace(/^Error: /, '');
      console.log(`${LOG} ${last}`);
    }
  };
  proc.stdout?.on('data', log);
  proc.stderr?.on('data', log);
  let ended = false;
  const again = (why: string) => {
    if (ended) return;
    ended = true;
    if (child === proc) child = null;
    lastExit = why;
    if (stopping) return;
    // Quick failures back off; a run that lasted starts from the short delay again
    const next = Date.now() - started > RESTART_MAX_MS ? RESTART_MIN_MS : delay;
    console.warn(`${LOG} Torrent engine stopped (${why}); starting it again in ${next / 1000}s`);
    restartTimer = setTimeout(() => {
      restartTimer = null;
      launch(Math.min(next * 2, RESTART_MAX_MS));
    }, next);
  };
  proc.once('error', (err) => again(`can't run ${config.localTorrentsBin}: ${err.message}`));
  proc.once('close', (code) => again(last || `exit code ${code}`));
}

/** Stops the engine, giving it time to save and to tell trackers it is leaving. */
export async function stopLocalTorrents(waitMs = 6_000): Promise<void> {
  stopping = true;
  if (restartTimer) clearTimeout(restartTimer);
  restartTimer = null;
  const proc = child;
  if (!proc) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => { proc.kill('SIGKILL'); resolve(); }, waitMs);
    proc.once('close', () => { clearTimeout(timer); resolve(); });
    proc.kill('SIGTERM');
  });
  child = null;
}

export class LocalTorrentsError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

async function call<T>(method: string, route: string, body?: unknown, timeoutMs = 15_000): Promise<T> {
  if (!localTorrentsOn()) throw new LocalTorrentsError('Local torrents are off (LOCAL_TORRENTS_ENABLED)', 503);
  let res: Response;
  try {
    res = await fetch(`http://127.0.0.1:${config.localTorrentsApiPort}${route}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new LocalTorrentsError(`The torrent engine isn't running${!child && lastExit ? `: ${lastExit}` : ''}`, 503);
  }
  const data: any = await res.json().catch(() => ({}));
  if (!res.ok) throw new LocalTorrentsError(data?.error || `The torrent engine answered ${res.status}`, res.status);
  return data as T;
}

export interface TunnelStatus {
  /** `off`: none is set. `failing`: one is, and torrents wait until it works. */
  state: 'off' | 'connecting' | 'connected' | 'failing';
  from: 'saved' | 'environment' | null;
  kind: string | null;
  server: string | null;
  dns: string[];
  error: string | null;
}

/** How the VPN or proxy is doing. Works while the engine doesn't. */
export async function tunnelStatus(): Promise<TunnelStatus> {
  const none = { from: null, kind: null, server: null, dns: [], error: null };
  let from: TunnelStatus['from'];
  try {
    const set = tunnelSettings();
    if (!set) return { state: 'off', ...none };
    from = set.from;
  } catch (err: any) { return { ...none, state: 'failing', error: err.message }; }
  const t = child ? (await localStatus().catch(() => null))?.tunnel as { kind: string; server: string; dns: string[]; connected: boolean } | null | undefined : null;
  if (t) return { state: t.connected ? 'connected' : 'failing', from, kind: t.kind, server: t.server, dns: t.dns, error: t.connected ? null : 'The VPN server isn\'t answering. Torrents wait until it does' };
  return { ...none, from, state: lastExit ? 'failing' : 'connecting', error: lastExit || null };
}

/** Starts the engine again with the VPN as it is set now, and waits to see whether it works. */
export async function restartWithTunnel(waitMs = 75_000): Promise<TunnelStatus> {
  await stopLocalTorrents();
  lastExit = '';
  startLocalTorrents();
  const until = Date.now() + waitMs;
  for (;;) {
    const s = await tunnelStatus();
    // Off is only true once the engine is back without one
    if (s.state === 'connected' || s.state === 'failing' || (s.state === 'off' && await localStatus().catch(() => null)) || Date.now() > until) return s;
    await new Promise((r) => setTimeout(r, 300));
  }
}

/** The world's view through the tunnel. */
export const checkTunnel = () => call<{ address: string; dns_seen_as: string[] }>('POST', '/tunnel/check', undefined, 90_000);

const hashPath = (hash: string): string => {
  if (!/^[a-f0-9]{40}$/i.test(hash)) throw new LocalTorrentsError('Not a torrent hash', 400);
  return `/torrents/${hash.toLowerCase()}`;
};

/** Files another client already downloaded. Times are in seconds. */
export interface ExistingFiles {
  /** Each file of the torrent in order, or null for one that was never downloaded. */
  files: Array<string | null>;
  path: string;
  uploaded: number;
  downloaded?: number;
  seeded_secs: number;
  added_at?: number;
  completed_at?: number;
}

/** Adds a magnet or a .torrent file; one it already has is left as it is. Returns its hash. */
export async function addLocal(source: string | Buffer, opts: { name?: string; category?: string; paused?: boolean; existing?: ExistingFiles; need?: Need; tracker?: TrackerRules } = {}): Promise<string> {
  const from = Buffer.isBuffer(source) ? { torrent: source.toString('base64') } : { magnet: source };
  return (await call<{ hash: string }>('POST', '/torrents', { ...from, ...opts })).hash;
}

export const listLocal = () => call<LocalTorrent[]>('GET', '/torrents');
export const localStatus = () => call<Record<string, unknown>>('GET', '/status');
export const pauseLocal = (hash: string) => call('POST', `${hashPath(hash)}/pause`);
export const resumeLocal = (hash: string) => call('POST', `${hashPath(hash)}/resume`);
/** Removes a torrent. With `keepOwing`, one that still owes its tracker seeding goes once that is done (`removed: false`). */
export const removeLocal = (hash: string, files: boolean, keepOwing = false) =>
  call<{ removed: boolean }>('DELETE', `${hashPath(hash)}?files=${files}&keep_owing=${keepOwing}`);
export const listTrackers = () => call<LocalTracker[]>('GET', '/trackers');
export const setTracker = (host: string, rules: TrackerRules) => call<LocalTracker[]>('PUT', `/trackers/${encodeURIComponent(host)}`, rules);
export const setLocalRule = (hash: string, rule: SeedRule | null) => call('PUT', `${hashPath(hash)}/rule`, rule);
export const setLocalLimits = (limits: { down_kbps?: number; up_kbps?: number }) => call<Record<string, unknown>>('PUT', '/limits', limits);
