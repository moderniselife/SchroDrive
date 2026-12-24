/**
 * What is being downloaded right now, in one small shape, for media servers that show a progress
 * bar next to each request (Tachyon). `GET /api/progress`, off unless `PROGRESS_API_ENABLED=true`.
 * Debrid torrents and local torrents look the same here: a name, a state, a percentage, a speed
 * and the time left.
 */

export type ProgressState = 'queued' | 'downloading' | 'finished' | 'failed' | 'paused';

export interface ProgressItem {
  name: string;
  /** `debrid` (a provider's cloud) or `local` (SchroDrive's own torrent client). */
  where: 'debrid' | 'local';
  /** The provider's id (`realdebrid`) or `local`. */
  provider: string;
  /** The provider as people say it ("Real-Debrid"). */
  providerName: string;
  state: ProgressState;
  /** The provider's own word, e.g. `waiting_files_selection`. */
  status: string;
  /** 0 to 100. */
  percent: number;
  size: number;
  /** Bytes a second; 0 when nothing is moving. */
  speedBps: number;
  /** Seconds left at the current speed; null when it isn't moving. */
  etaSecs: number | null;
  /** Seeders the provider is connected to or sees, while it downloads; null when it doesn't say. */
  seeders: number | null;
  /** Waits in the provider's queue, and `POST /api/progress/start` with this id starts it now. */
  startId: string | null;
  addedAt: string | null;
}

const FAILED = ['error', 'dead', 'virus', 'magnet_error', 'compressing_error', 'failed'];
const QUEUED = ['queued', 'magnet_conversion', 'waiting_files_selection', 'waiting', 'metadl', 'checking', 'pending'];
const DONE = ['downloaded', 'completed', 'complete', 'seeding', 'cached', 'finished', 'done'];

/** A provider's status word as one of five states. Completed always wins over a stale word. */
export function stateOf(status: string, percent: number): ProgressState {
  const s = status.toLowerCase();
  if (percent >= 100 || DONE.includes(s)) return 'finished';
  if (FAILED.some((f) => s.includes(f))) return 'failed';
  if (s.includes('pause')) return 'paused';
  if (QUEUED.includes(s)) return 'queued';
  return percent > 0 || s.includes('download') || s.includes('upload') || s.includes('compress') ? 'downloading' : 'queued';
}

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

export function etaOf(size: number, percent: number, speedBps: number): number | null {
  if (speedBps <= 0 || size <= 0 || percent >= 100) return null;
  return Math.round((size * (100 - percent)) / 100 / speedBps);
}

/** Real-Debrid and AllDebrid say `seeders`, TorBox says `seeds`. Finished ones no longer have any. */
function seedersOf(state: ProgressState, raw: any): number | null {
  return state === 'downloading' || state === 'queued' ? seedersIn(raw) : null;
}

/** The seeders a service reports for a torrent, or null when it doesn't. */
export function seedersIn(raw: any): number | null {
  const n = raw?.seeders ?? raw?.seeds;
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : null;
}

/** Its download speed, by the names the services use. */
export function speedIn(raw: any): number {
  return Math.max(0, ...['speed', 'download_speed', 'downloadSpeed', 'down_speed', 'rate_download', 'downloadRate'].map((k) => num(raw?.[k])));
}

export interface DebridTorrent {
  name: string;
  status?: string;
  progress?: number;
  bytes?: number;
  addedAt?: Date | string;
  raw?: any;
}

export function fromDebrid(provider: { id: string; displayName: string }, t: DebridTorrent): ProgressItem {
  const status = String(t.status || 'unknown');
  const percent = clamp(num(t.progress), 0, 100);
  const state = stateOf(status, percent);
  const size = num(t.bytes);
  const speedBps = state === 'downloading' ? num(t.raw?.speed) || num(t.raw?.download_speed) : 0;
  const added = t.addedAt || t.raw?.added || t.raw?.created_at;
  const when = added ? new Date(added) : null;
  return {
    name: t.name,
    where: 'debrid',
    provider: provider.id,
    providerName: provider.displayName,
    state,
    status,
    percent: state === 'finished' ? 100 : percent,
    size,
    speedBps,
    etaSecs: etaOf(size, percent, speedBps),
    seeders: seedersOf(state, t.raw),
    startId: null,
    addedAt: when && !Number.isNaN(when.getTime()) ? when.toISOString() : null,
  };
}

/** One that waits in the provider's own queue. */
export function fromQueue(provider: { id: string; displayName: string }, t: DebridTorrent & { id: string }): ProgressItem {
  return { ...fromDebrid(provider, { ...t, status: 'queued', progress: 0 }), seeders: null, startId: t.id };
}

export interface LocalLike {
  name: string;
  state: string;
  finished?: boolean;
  size: number;
  done: number;
  down_bps: number;
  added_at: number;
}

export function fromLocal(t: LocalLike): ProgressItem {
  const percent = t.size > 0 ? clamp((t.done / t.size) * 100, 0, 100) : 0;
  const state: ProgressState =
    t.finished || t.state === 'seeding' || t.state === 'done' ? 'finished'
    : t.state === 'error' || t.state === 'disk_full' ? 'failed'
    : t.state === 'paused' ? 'paused'
    : t.state === 'downloading' ? 'downloading'
    : 'queued';
  const speedBps = state === 'downloading' ? num(t.down_bps) : 0;
  return {
    name: t.name,
    where: 'local',
    provider: 'local',
    providerName: 'SchroDrive',
    state,
    status: t.state,
    percent: state === 'finished' ? 100 : percent,
    size: num(t.size),
    speedBps,
    etaSecs: etaOf(t.size, percent, speedBps),
    seeders: null,
    startId: null,
    addedAt: t.added_at ? new Date(t.added_at * 1000).toISOString() : null,
  };
}

/**
 * Everything not finished, plus what finished in the last `days` days, so a media server can tell
 * "done, not in the library yet" from "never heard of it". Newest first.
 */
export function recent(items: ProgressItem[], days: number, now = Date.now()): ProgressItem[] {
  const since = now - days * 86_400_000;
  return items
    .filter((i) => i.state !== 'finished' || !i.addedAt || new Date(i.addedAt).getTime() >= since)
    .sort((a, b) => new Date(b.addedAt || 0).getTime() - new Date(a.addedAt || 0).getTime());
}
